//! TLS for HTTPS requests: verify (the default) or no-verify.
//!
//! The same two encrypted modes as the database connections (core-db's
//! tls.rs, D-30), duplicated rather than shared: core-db is Arrow and three
//! database drivers, too much to link for sixty lines.
//!
//! Configs are built once per mode and reused. Loading the system's roots
//! reads and parses a few hundred certificates, tens of milliseconds that would
//! otherwise land on every request's TLS stage.

use std::sync::{Arc, OnceLock};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tls {
    /// The certificate is checked against the system's roots (corporate CAs
    /// included), or Mozilla's list if the system has none, and the name
    /// against the URL's host.
    #[default]
    Verify,
    /// Encrypted, certificate not checked: for self-signed development
    /// servers, and labelled as such in the UI.
    NoVerify,
}

impl Tls {
    /// From a saved request's `tls` field. Unknown values are an error: a typo
    /// must not quietly turn verification off.
    pub fn parse(s: &str) -> Result<Tls, String> {
        match s.trim() {
            "" | "verify" => Ok(Tls::Verify),
            "no-verify" => Ok(Tls::NoVerify),
            other => Err(format!("unknown tls mode {other:?}: use verify or no-verify")),
        }
    }
}

fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn build(mode: Tls) -> Result<Arc<ClientConfig>, String> {
    let builder = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?;
    let mut config = match mode {
        Tls::Verify => {
            let mut roots = RootCertStore::empty();
            for cert in rustls_native_certs::load_native_certs().certs {
                // One malformed system certificate must not sink the rest.
                let _ = roots.add(cert);
            }
            if roots.is_empty() {
                roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            }
            builder.with_root_certificates(roots).with_no_client_auth()
        }
        Tls::NoVerify => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AnyCert(provider())))
            .with_no_client_auth(),
    };
    // HTTP/1.1 only: say so, or an h2-only server would pick h2 and we would
    // speak 1.1 at it.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

pub(crate) fn config(mode: Tls) -> Result<Arc<ClientConfig>, String> {
    static VERIFY: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    static NO_VERIFY: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    let slot = match mode {
        Tls::Verify => &VERIFY,
        Tls::NoVerify => &NO_VERIFY,
    };
    slot.get_or_init(|| build(mode)).clone()
}

pub(crate) fn server_name(host: &str) -> Result<ServerName<'static>, String> {
    ServerName::try_from(host.to_string()).map_err(|e| format!("{host}: not a valid TLS server name ({e})"))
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
