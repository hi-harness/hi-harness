package com.hiharness.hubcrypto

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.math.ec.rfc7748.X25519
import org.bouncycastle.math.ec.rfc8032.Ed25519

private const val FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
private fun ByteArray.encoded(): String = Base64.encodeToString(this, FLAGS)
private fun String.bytes(size: Int? = null): ByteArray = Base64.decode(this, FLAGS).also {
  require(size == null || it.size == size) { "Invalid cryptographic input length" }
}

private val random = SecureRandom()

private fun keyPair(signing: Boolean): Map<String, String> {
  val secret = ByteArray(32)
  val publicKey = ByteArray(32)
  if (signing) {
    Ed25519.generatePrivateKey(random, secret)
    Ed25519.generatePublicKey(secret, 0, publicKey, 0)
  } else {
    X25519.generatePrivateKey(random, secret)
    X25519.generatePublicKey(secret, 0, publicKey, 0)
  }
  return mapOf("publicKeyBase64Url" to publicKey.encoded(), "privateKeyBase64Url" to secret.encoded())
}

private fun aes(mode: Int, key: String, iv: String, content: String, aad: String): String {
  val cipher = Cipher.getInstance("AES/GCM/NoPadding")
  cipher.init(mode, SecretKeySpec(key.bytes(32), "AES"), GCMParameterSpec(128, iv.bytes(12)))
  cipher.updateAAD(aad.bytes())
  return cipher.doFinal(content.bytes()).encoded()
}

class HhHubCryptoModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("HhHubCrypto")
    Function("randomBytes") { length: Int ->
      require(length in 0..65536)
      ByteArray(length).also { random.nextBytes(it) }.encoded()
    }
    AsyncFunction("generateEd25519KeyPair") { keyPair(true) }
    AsyncFunction("ed25519Sign") { seed: String, data: String ->
      val message = data.bytes()
      val signature = ByteArray(64)
      Ed25519.sign(seed.bytes(32), 0, message, 0, message.size, signature, 0)
      signature.encoded()
    }
    AsyncFunction("ed25519Verify") { publicKey: String, data: String, signature: String ->
      val message = data.bytes()
      Ed25519.verify(signature.bytes(64), 0, publicKey.bytes(32), 0, message, 0, message.size)
    }
    AsyncFunction("generateX25519KeyPair") { keyPair(false) }
    AsyncFunction("x25519DeriveSharedSecret") { privateKey: String, peer: String ->
      val secret = ByteArray(32)
      require(X25519.calculateAgreement(privateKey.bytes(32), 0, peer.bytes(32), 0, secret, 0))
      secret.encoded()
    }
    AsyncFunction("hkdfSha256") { ikm: String, salt: String, info: String, length: Int ->
      require(length in 1..(255 * 32))
      val hkdf = HKDFBytesGenerator(SHA256Digest())
      hkdf.init(HKDFParameters(ikm.bytes(), salt.bytes(), info.bytes()))
      ByteArray(length).also { hkdf.generateBytes(it, 0, length) }.encoded()
    }
    AsyncFunction("sha256") { data: String ->
      MessageDigest.getInstance("SHA-256").digest(data.bytes()).encoded()
    }
    AsyncFunction("aesGcmEncrypt") { key: String, iv: String, plaintext: String, aad: String ->
      aes(Cipher.ENCRYPT_MODE, key, iv, plaintext, aad)
    }
    AsyncFunction("aesGcmDecrypt") { key: String, iv: String, ciphertext: String, aad: String ->
      aes(Cipher.DECRYPT_MODE, key, iv, ciphertext, aad)
    }
  }
}
