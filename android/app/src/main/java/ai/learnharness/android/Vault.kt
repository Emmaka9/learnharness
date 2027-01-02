package ai.learnharness.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The key that encrypts saved API keys and sign-ins. It is stored encrypted by
 * a second key, which Android's Keystore never lets out of the phone's secure
 * hardware. The server gets it over its input at each start.
 */
internal object Vault {
	private const val ALIAS = "vault"
	private const val IV = 12

	fun key(context: Context): ByteArray {
		val file = File(context.noBackupFilesDir, "vault")
		if (file.isFile) {
			unwrap(file.readBytes())?.let { return it }
			// The Keystore no longer has our key, for example after a system
			// reset of it. What it protected is unreadable: ask for keys again.
			Log.w(ServerService.TAG, "The Keystore key is gone; saved API keys must be entered again")
			File(context.noBackupFilesDir, "auth").deleteRecursively()
		}
		val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
		val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, createWrapper()) }
		val wrapped = cipher.iv + cipher.doFinal(key)
		val staged = File(file.path + ".new")
		FileOutputStream(staged).use { it.write(wrapped); it.fd.sync() }
		check(staged.renameTo(file)) { "Could not save the storage key" }
		return key
	}

	/** Null when the key cannot be recovered. A busy Keystore can fail once, so ask again. */
	private fun unwrap(wrapped: ByteArray): ByteArray? {
		repeat(4) { attempt ->
			try {
				val wrapper = keystore().getKey(ALIAS, null) as SecretKey? ?: return null
				val cipher = Cipher.getInstance("AES/GCM/NoPadding")
				cipher.init(Cipher.DECRYPT_MODE, wrapper, GCMParameterSpec(128, wrapped, 0, IV))
				return cipher.doFinal(wrapped, IV, wrapped.size - IV)
			} catch (problem: GeneralSecurityException) {
				Log.w(ServerService.TAG, "Keystore, attempt ${attempt + 1}", problem)
				Thread.sleep(500)
			}
		}
		return null
	}

	private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

	private fun createWrapper(): SecretKey {
		val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
		generator.init(
			KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
				.setBlockModes(KeyProperties.BLOCK_MODE_GCM)
				.setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
				.setKeySize(256)
				.build()
		)
		return generator.generateKey()
	}
}
