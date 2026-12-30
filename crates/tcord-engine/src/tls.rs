//! TLS for HTTP, chosen here and not by a library's defaults: the certificates are built in, so
//! one file works on a system without any, and `ring` is the only cryptography library.

use std::sync::Arc;

use rustls::{ClientConfig, RootCertStore};

use crate::error::{EngineError, Result};

pub(crate) fn config() -> Result<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| EngineError::Network(error.to_string()))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

#[cfg(test)]
mod tests {
    use tokio::io::AsyncReadExt;

    use super::*;

    #[tokio::test]
    async fn the_client_starts_a_handshake_with_this_setup() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "https://localhost:{}",
            listener.local_addr().unwrap().port()
        );
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut hello = vec![0; 4096];
            let length = socket.read(&mut hello).await.unwrap();
            hello.truncate(length);
            hello
        });
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(config().unwrap())
            .build()
            .unwrap();
        assert!(client.get(url).send().await.is_err());
        let hello = server.await.unwrap();
        // A handshake that offers this protocol only.
        assert_eq!(hello.first(), Some(&22));
        let offers = |name: &[u8]| hello.windows(name.len()).any(|part| part == name);
        assert!(offers(b"\x00\x09\x08http/1.1"));
    }
}
