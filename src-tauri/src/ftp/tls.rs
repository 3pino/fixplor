//! FTPS（明示的な TLS）の、サーバーの証明書の確認。
//!  - 固定（指紋）があれば、その証明書だけを受け入れる（WebDAV の固定と同じ置き場・同じ指紋）。
//!  - 無ければ、通常の確認（OS の証明書の保管庫。Android は同梱の証明書）。通らなければ、`tls` で断って、画面が確認のダイアログを出す。
//!
//! 示された葉の証明書は、確認の結果と一緒に一時記憶しておく（失敗の理由を、固定の話に直すため・確認のため）。

use crate::webdav::pin::{fingerprint_of, Fingerprint, PIN_MISMATCH};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as TlsError, RootCertStore, SignatureScheme};
use std::sync::{Arc, Mutex};

/// 握手で示された葉の証明書と、確認が通ったか
#[derive(Debug, Clone)]
pub struct Seen {
    pub der: Vec<u8>,
    pub ok: bool,
    pub expired: bool,
}

pub type SeenSlot = Arc<Mutex<Option<Seen>>>;

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// 通常の確認に使う、信頼する認証局（デスクトップは OS の保管庫、Android は同梱の Mozilla のもの）
fn roots() -> RootCertStore {
    #[allow(unused_mut)]
    let mut store = RootCertStore::empty();
    #[cfg(not(target_os = "android"))]
    for cert in rustls_native_certs::load_native_certs().certs {
        // 読めない証明書は、使わないだけ
        let _ = store.add(cert);
    }
    #[cfg(target_os = "android")]
    store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    store
}

#[derive(Debug)]
struct Verifier {
    /// 固定。あれば、これだけを見る
    pin: Option<Fingerprint>,
    /// 固定が無いときの、通常の確認。信頼できる認証局が 1 つも無ければ無い（どんな証明書も通らない）
    normal: Option<Arc<dyn ServerCertVerifier>>,
    seen: SeenSlot,
    algs: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(&self, end_entity: &CertificateDer<'_>, intermediates: &[CertificateDer<'_>], name: &ServerName<'_>, ocsp: &[u8], now: UnixTime) -> Result<ServerCertVerified, TlsError> {
        let verdict = match &self.pin {
            Some(want) if fingerprint_of(end_entity.as_ref()) == *want => Ok(ServerCertVerified::assertion()),
            Some(_) => Err(TlsError::General(PIN_MISMATCH.into())),
            None => match &self.normal {
                Some(v) => v.verify_server_cert(end_entity, intermediates, name, ocsp, now),
                None => Err(TlsError::InvalidCertificate(rustls::CertificateError::UnknownIssuer)),
            },
        };
        let expired = matches!(verdict, Err(TlsError::InvalidCertificate(rustls::CertificateError::Expired | rustls::CertificateError::ExpiredContext { .. })));
        *self.seen.lock().unwrap() = Some(Seen { der: end_entity.as_ref().to_vec(), ok: verdict.is_ok(), expired });
        verdict
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(message, cert, dss, &self.algs)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, dss, &self.algs)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algs.supported_schemes()
    }
}

/// 制御・データの接続の TLS の設定。`pin` があればその証明書だけを受け入れる。示された証明書は `seen` に残る
pub fn config(pin: Option<Fingerprint>, seen: SeenSlot) -> crate::fs::FsResult<ClientConfig> {
    let p = provider();
    let normal = WebPkiServerVerifier::builder_with_provider(Arc::new(roots()), p.clone()).build().ok().map(|v| v as Arc<dyn ServerCertVerifier>);
    let verifier = Arc::new(Verifier { pin, normal, seen, algs: p.signature_verification_algorithms });
    Ok(ClientConfig::builder_with_provider(p)
        .with_safe_default_protocol_versions()
        .map_err(|e| crate::fs::FsError::new("io", e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}
