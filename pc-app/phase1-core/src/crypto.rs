//! Crypto primitives for Phase1 PC (WP3):
//! - base64url no padding (strict canonical trailing bits);
//! - SHA-1/SHA-512 via Windows CNG (OS-audited bcrypt.dll);
//! - Ed25519 verification via `ed25519-dalek` (`verify_strict`), replacing the WP2
//!   hand-written TweetNaCl-style prototype.

/// base64url (RFC 4648 §5) without padding.
pub fn b64url_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut i = 0;
    while i + 3 <= data.len() {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(T[((n >> 6) & 63) as usize] as char);
        out.push(T[(n & 63) as usize] as char);
        i += 3;
    }
    match data.len() - i {
        1 => {
            let n = (data[i] as u32) << 16;
            out.push(T[((n >> 18) & 63) as usize] as char);
            out.push(T[((n >> 12) & 63) as usize] as char);
        }
        2 => {
            let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8);
            out.push(T[((n >> 18) & 63) as usize] as char);
            out.push(T[((n >> 12) & 63) as usize] as char);
            out.push(T[((n >> 6) & 63) as usize] as char);
        }
        _ => {}
    }
    out
}

pub fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.contains('=') {
        return Err("base64url padding not allowed".into());
    }
    if s.is_empty() {
        return Ok(Vec::new());
    }
    // Length 1 mod 4 can never be canonical base64.
    if s.len() % 4 == 1 {
        return Err("invalid base64url length".into());
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return Err(format!("invalid base64url char: {b}")),
        };
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    // Reject non-zero trailing bits (canonical encoding).
    if bits > 0 && (buf & ((1 << bits) - 1)) != 0 {
        return Err("non-canonical base64url trailing bits".into());
    }
    Ok(out)
}

#[cfg(windows)]
fn cng_hash(alg: windows_sys::core::PCWSTR, input: &[u8], out: &mut [u8]) -> Result<(), String> {
    use std::ptr;
    use windows_sys::Win32::Security::Cryptography::{
        BCryptCloseAlgorithmProvider, BCryptHash, BCryptOpenAlgorithmProvider,
    };
    let mut h = ptr::null_mut();
    let status = unsafe { BCryptOpenAlgorithmProvider(&mut h, alg, ptr::null(), 0) };
    if status < 0 {
        return Err(format!("BCryptOpenAlgorithmProvider failed: {status:#x}"));
    }
    let status = unsafe {
        BCryptHash(
            h,
            ptr::null(),
            0,
            input.as_ptr(),
            input.len() as u32,
            out.as_mut_ptr(),
            out.len() as u32,
        )
    };
    unsafe {
        BCryptCloseAlgorithmProvider(h, 0);
    }
    if status < 0 {
        return Err(format!("BCryptHash failed: {status:#x}"));
    }
    Ok(())
}

#[cfg(windows)]
pub fn sha1_bytes(input: &[u8]) -> Option<[u8; 20]> {
    let mut out = [0u8; 20];
    cng_hash(
        windows_sys::Win32::Security::Cryptography::BCRYPT_SHA1_ALGORITHM,
        input,
        &mut out,
    )
    .ok()?;
    Some(out)
}

#[cfg(windows)]
pub fn sha512_bytes(input: &[u8]) -> Option<[u8; 64]> {
    let mut out = [0u8; 64];
    cng_hash(
        windows_sys::Win32::Security::Cryptography::BCRYPT_SHA512_ALGORITHM,
        input,
        &mut out,
    )
    .ok()?;
    Some(out)
}

#[cfg(not(windows))]
pub fn sha1_bytes(_input: &[u8]) -> Option<[u8; 20]> {
    None
}
#[cfg(not(windows))]
pub fn sha512_bytes(_input: &[u8]) -> Option<[u8; 64]> {
    None
}

/// Ed25519 verification (RFC 8032) using `ed25519-dalek` strict verification.
/// Returns false for malformed/short keys, invalid signatures, or non-canonical signatures.
pub fn ed25519_verify(public_key: &[u8], signature: &[u8], message: &[u8]) -> bool {
    if public_key.len() != 32 || signature.len() != 64 {
        return false;
    }
    let pk: [u8; 32] = match public_key.try_into() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let sig: [u8; 64] = match signature.try_into() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let vk = match ed25519_dalek::VerifyingKey::from_bytes(&pk) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let sig = ed25519_dalek::Signature::from_bytes(&sig);
    vk.verify_strict(message, &sig).is_ok()
}

/// Derive the raw 32-byte Ed25519 public key from a 32-byte seed (used for fixtures/tests).
pub fn ed25519_public_from_seed(seed: &[u8; 32]) -> [u8; 32] {
    ed25519_dalek::SigningKey::from_bytes(seed).verifying_key().to_bytes()
}

/// Sign a message with an Ed25519 seed. Used only by local mock/test issuers; the production
/// control plane owns approval signing keys.
pub fn ed25519_sign(seed: &[u8; 32], message: &[u8]) -> [u8; 64] {
    use ed25519_dalek::Signer;
    ed25519_dalek::SigningKey::from_bytes(seed).sign(message).to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn base64url_strict_roundtrip() {
        for len in 0..40 {
            let data: Vec<u8> = (0..len).map(|i| (i as u8).wrapping_mul(37)).collect();
            let enc = b64url_encode(&data);
            assert!(!enc.contains('='));
            assert_eq!(b64url_decode(&enc).unwrap(), data);
        }
        assert!(b64url_decode("YQ==").is_err());
        assert!(b64url_decode("YR").is_err()); // non-zero trailing bits
    }

    #[test]
    fn sha1_sha512_known_vectors() {
        assert_eq!(hex(&sha1_bytes(b"abc").unwrap()), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            hex(&sha512_bytes(b"abc").unwrap()),
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
        );
    }

    #[test]
    fn rfc8032_test_vector_1_verifies_with_dalek() {
        let pk = hex_to_bytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        let sig = hex_to_bytes(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        );
        assert!(ed25519_verify(&pk, &sig, b""));
        assert!(!ed25519_verify(&pk, &sig, b"x"));
        assert!(!ed25519_verify(&pk[..31], &sig, b""));
        assert!(!ed25519_verify(&pk, &sig[..63], b""));
    }

    #[test]
    fn sign_and_verify_roundtrip_rejects_tamper() {
        let seed = [7u8; 32];
        let pk = ed25519_public_from_seed(&seed);
        let sig = ed25519_sign(&seed, b"rc-test-message");
        assert!(ed25519_verify(&pk, &sig, b"rc-test-message"));
        assert!(!ed25519_verify(&pk, &sig, b"rc-test-messagf"));
    }

    fn hex_to_bytes(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
}