//! Device-key wrapping with the freedesktop Secret Service (Linux) or Credential Manager
//! (Windows), in the Phase 5 format: a random 32-byte wrapping key (stored base64 in the
//! keyring) and `nonce(12) || AES-256-GCM(data key) || tag(16)` with associated data
//! "Hopline Linux device key v1" (the same text on Windows: one format on every desktop).
//! The Tauri build uses its own keyring item (service dev.hopline.app), separate from the
//! Python desktop app's item. No store means unavailable, never a plain fallback.
use std::sync::Mutex;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;

pub const SERVICE: &str = "dev.hopline.app";
pub const ACCOUNT: &str = "device-key-wrapping-v1";
pub const CONTEXT: &[u8] = b"Hopline Linux device key v1";

/// Where the wrapping key lives. The real one is the system keyring; tests use memory.
pub trait KeyStore: Send + Sync {
    /// `Ok(None)` when the store works but holds no key yet.
    fn get(&self) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, secret: &[u8]) -> Result<(), String>;
}

/// The Linux Secret Service. Android uses the Keystore through android.rs instead.
pub struct SystemKeyring;

const UNAVAILABLE: &str = "The system keyring is unavailable.";

/// The keyring service: dev.hopline.app. e2e builds may use a throwaway name starting with
/// `dev.hopline.e2e.` (HOPLINE_E2E_KEYRING_SERVICE), because Windows has no throwaway
/// Credential Manager the way Linux tests have a throwaway Secret Service.
#[cfg(not(target_os = "android"))]
fn service() -> String {
    if cfg!(feature = "e2e") {
        if let Ok(name) = std::env::var("HOPLINE_E2E_KEYRING_SERVICE") {
            if name.starts_with("dev.hopline.e2e.") && name.len() <= 80 {
                return name;
            }
        }
    }
    SERVICE.into()
}

/// Linux: the Secret Service. Windows: Credential Manager (a generic credential named
/// `device-key-wrapping-v1.dev.hopline.app`). Both hold the same base64 wrapping key.
#[cfg(not(target_os = "android"))]
impl KeyStore for SystemKeyring {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        let entry = keyring::Entry::new(&service(), ACCOUNT).map_err(|_| UNAVAILABLE.to_string())?;
        match entry.get_secret() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(UNAVAILABLE.into()),
        }
    }

    fn set(&self, secret: &[u8]) -> Result<(), String> {
        let entry = keyring::Entry::new(&service(), ACCOUNT).map_err(|_| UNAVAILABLE.to_string())?;
        entry.set_secret(secret).map_err(|_| "The system keyring could not save the Hopline key.".into())
    }
}

#[cfg(target_os = "android")]
impl KeyStore for SystemKeyring {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        Err(UNAVAILABLE.into())
    }
    fn set(&self, _: &[u8]) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }
}

pub struct SecureStore<S: KeyStore> {
    store: S,
    lock: Mutex<()>,
}

impl<S: KeyStore> SecureStore<S> {
    pub fn new(store: S) -> Self {
        SecureStore { store, lock: Mutex::new(()) }
    }

    /// False when there is no working Secret Service; the page then offers a master password.
    pub fn available(&self) -> bool {
        self.store.get().is_ok()
    }

    fn key(&self, create: bool) -> Result<[u8; 32], String> {
        let _guard = self.lock.lock().unwrap();
        let stored = match self.store.get()? {
            Some(secret) => secret,
            None if create => {
                let mut key = [0u8; 32];
                getrandom::getrandom(&mut key).map_err(|_| "Hopline could not create a key.".to_string())?;
                let secret = STANDARD.encode(key).into_bytes();
                self.store.set(&secret)?;
                // Read it back so a keyring that silently drops writes is caught now.
                if self.store.get()?.as_deref() != Some(secret.as_slice()) {
                    return Err("The system keyring could not verify the Hopline key.".into());
                }
                secret
            }
            None => return Err("The Hopline key could not be read from the system keyring.".into()),
        };
        let text = std::str::from_utf8(&stored).map(str::trim).unwrap_or("");
        let key = STANDARD.decode(text).map_err(|_| "The system keyring returned an invalid Hopline key.".to_string())?;
        key.try_into().map_err(|_| "The system keyring returned an invalid Hopline key.".into())
    }

    /// Wraps (32 bytes in, 60 out) or unwraps (60 in, 32 out). Base64 on both sides.
    pub fn crypt(&self, value: &str, wrap: bool) -> Result<String, String> {
        let data = STANDARD.decode(value).map_err(|_| "Invalid system keyring payload.".to_string())?;
        if data.len() != if wrap { 32 } else { 60 } {
            return Err("Invalid system keyring payload.".into());
        }
        let key = self.key(wrap)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "Invalid key.".to_string())?;
        let result = if wrap {
            let mut nonce = [0u8; 12];
            getrandom::getrandom(&mut nonce).map_err(|_| "Hopline could not create a nonce.".to_string())?;
            let sealed = cipher
                .encrypt(Nonce::from_slice(&nonce), Payload { msg: &data, aad: CONTEXT })
                .map_err(|_| "The device key could not be wrapped.".to_string())?;
            [nonce.as_slice(), &sealed].concat()
        } else {
            cipher
                .decrypt(Nonce::from_slice(&data[..12]), Payload { msg: &data[12..], aad: CONTEXT })
                .map_err(|_| "The system keyring could not authenticate the device key.".to_string())?
        };
        Ok(STANDARD.encode(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Memory(Mutex<Option<Vec<u8>>>, bool);

    impl KeyStore for Memory {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            if self.1 {
                return Err(UNAVAILABLE.into());
            }
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, secret: &[u8]) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(secret.to_vec());
            Ok(())
        }
    }

    #[test]
    fn wrap_and_unwrap_round_trip_in_the_phase5_format() {
        let store = SecureStore::new(Memory::default());
        let raw = STANDARD.encode((0u8..32).collect::<Vec<_>>());
        let wrapped = store.crypt(&raw, true).unwrap();
        assert_eq!(STANDARD.decode(&wrapped).unwrap().len(), 60);
        assert_eq!(store.crypt(&wrapped, false).unwrap(), raw);
        // Readable by the Python desktop format: base64 key, AES-GCM with the same context.
        let key = STANDARD.decode(store.store.0.lock().unwrap().clone().unwrap()).unwrap();
        let blob = STANDARD.decode(&wrapped).unwrap();
        let plain = Aes256Gcm::new_from_slice(&key)
            .unwrap()
            .decrypt(Nonce::from_slice(&blob[..12]), Payload { msg: &blob[12..], aad: CONTEXT })
            .unwrap();
        assert_eq!(plain, (0u8..32).collect::<Vec<_>>());
    }

    #[test]
    fn unwrap_never_creates_a_key_and_rejects_tampering() {
        let store = SecureStore::new(Memory::default());
        let blob = STANDARD.encode([7u8; 60]);
        assert!(store.crypt(&blob, false).unwrap_err().contains("could not be read"));
        assert!(store.store.0.lock().unwrap().is_none(), "unwrap must not create a key");
        let wrapped = store.crypt(&STANDARD.encode([1u8; 32]), true).unwrap();
        let mut bytes = STANDARD.decode(wrapped).unwrap();
        bytes[20] ^= 1;
        assert!(store.crypt(&STANDARD.encode(bytes), false).unwrap_err().contains("authenticate"));
        assert!(store.crypt(&STANDARD.encode([1u8; 31]), true).is_err());
        assert!(store.crypt("not base64!", true).is_err());
    }

    #[test]
    fn no_secret_service_means_unavailable_never_plain() {
        let store = SecureStore::new(Memory(Mutex::new(None), true));
        assert!(!store.available());
        assert_eq!(store.crypt(&STANDARD.encode([1u8; 32]), true).unwrap_err(), UNAVAILABLE);
    }
}
