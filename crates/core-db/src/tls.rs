//! Encrypted database connections (D-30).
//!
//! Three modes, chosen per profile:
//!
//! - **off**: plaintext, as before. The panel warns for a remote host.
//! - **verify**: TLS, the server's certificate checked against the system's
//!   trusted roots (Postgres; corporate CAs included) or Mozilla's list
//!   (MySQL), and the host name checked against it.
//! - **no-verify**: TLS, certificate not checked. Encrypts against a passive
//!   listener, not against an active one; for self-signed servers, and said
//!   so in the UI.
//!
//! With TLS on, a server that refuses it is an error, never a fallback to
//! plaintext: Postgres's default `sslmode=prefer` would silently downgrade.
//! rustls on the ring backend throughout (CLAUDE.md 18.7).

use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tls {
    #[default]
    Off,
    Verify,
    NoVerify,
}

impl Tls {
    /// From a profile's `tls` field. Unknown values are an error, not a guess:
    /// a typo must not quietly mean "off".
    pub fn parse(s: &str) -> Result<Tls, String> {
        match s.trim() {
            "" | "off" => Ok(Tls::Off),
            "verify" => Ok(Tls::Verify),
            "no-verify" => Ok(Tls::NoVerify),
            other => Err(format!("unknown tls mode {other:?}: use off, verify or no-verify")),
        }
    }
}

fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// The rustls client config for `mode`, or `None` for plaintext.
pub fn client_config(mode: Tls) -> Result<Option<ClientConfig>, String> {
    let builder = || {
        ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())
    };
    Ok(match mode {
        Tls::Off => None,
        Tls::Verify => {
            let mut roots = RootCertStore::empty();
            let found = rustls_native_certs::load_native_certs();
            for cert in found.certs {
                // One malformed system certificate must not sink the rest.
                let _ = roots.add(cert);
            }
            if roots.is_empty() {
                return Err("no trusted root certificates found on this system".into());
            }
            Some(builder()?.with_root_certificates(roots).with_no_client_auth())
        }
        Tls::NoVerify => Some(
            builder()?
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(AnyCert(provider())))
                .with_no_client_auth(),
        ),
    })
}

/// Accepts any certificate, but still checks that the handshake is signed by
/// the key in it, so the session is at least bound to that key.
#[derive(Debug)]
struct AnyCert(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for AnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_parse_strictly() {
        assert_eq!(Tls::parse("").unwrap(), Tls::Off);
        assert_eq!(Tls::parse("verify").unwrap(), Tls::Verify);
        assert_eq!(Tls::parse("no-verify").unwrap(), Tls::NoVerify);
        assert!(Tls::parse("veryfy").is_err(), "a typo must not mean off");
    }

    #[test]
    fn configs_build_for_every_mode() {
        assert!(client_config(Tls::Off).unwrap().is_none());
        assert!(client_config(Tls::NoVerify).unwrap().is_some());
        // Needs the system's CA bundle, which every desktop has.
        match client_config(Tls::Verify) {
            Ok(c) => assert!(c.is_some()),
            Err(e) => eprintln!("SKIPPED verify: {e}"),
        }
    }
}
