//! Content-Encoding: gzip, deflate and br, with a cap on the decoded size.
//!
//! The cap is the point: a 30 KB gzip of zeros inflates to 30 MB, and a
//! crafted brotli stream to far more. Decoding stops at `max` bytes.

use std::io::Read;

/// Decode `data` per `encoding`. `Ok((bytes, cut))`; `cut` when the decoded
/// body passed `max` and was truncated there.
pub fn decode(encoding: &str, data: &[u8], max: usize) -> Result<(Vec<u8>, bool), String> {
    let reader: Box<dyn Read + '_> = match encoding {
        "gzip" | "x-gzip" => Box::new(flate2::read::MultiGzDecoder::new(data)),
        // "deflate" means zlib-wrapped by the spec, raw deflate by some
        // servers; the zlib header is two bytes with a checksum, so tell them
        // apart instead of guessing.
        "deflate" if is_zlib(data) => Box::new(flate2::read::ZlibDecoder::new(data)),
        "deflate" => Box::new(flate2::read::DeflateDecoder::new(data)),
        "br" => Box::new(brotli_decompressor::Decompressor::new(data, 64 * 1024)),
        other => return Err(format!("unsupported content-encoding {other:?}")),
    };
    let mut out = Vec::new();
    reader
        .take(max as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("cannot decode {encoding} body: {e}"))?;
    let cut = out.len() > max;
    out.truncate(max);
    Ok((out, cut))
}

fn is_zlib(d: &[u8]) -> bool {
    d.len() >= 2 && d[0] & 0x0f == 8 && (u16::from(d[0]) << 8 | u16::from(d[1])) % 31 == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn decodes_gzip_and_both_deflates_and_caps_a_bomb() {
        let text = b"hello hello hello".repeat(100);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&text).unwrap();
        let gz = gz.finish().unwrap();
        assert_eq!(decode("gzip", &gz, 1 << 20).unwrap(), (text.clone(), false));

        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        z.write_all(&text).unwrap();
        assert_eq!(decode("deflate", &z.finish().unwrap(), 1 << 20).unwrap().0, text);
        let mut raw = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
        raw.write_all(&text).unwrap();
        assert_eq!(decode("deflate", &raw.finish().unwrap(), 1 << 20).unwrap().0, text);

        let mut bomb = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        bomb.write_all(&vec![0u8; 50 << 20]).unwrap();
        let bomb = bomb.finish().unwrap();
        assert!(bomb.len() < 100_000);
        let (out, cut) = decode("gzip", &bomb, 1 << 20).unwrap();
        assert!(cut);
        assert_eq!(out.len(), 1 << 20);

        assert!(decode("gzip", b"not gzip", 100).is_err());
        assert!(decode("zstd", b"", 100).is_err());
    }
}
