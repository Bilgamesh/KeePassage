import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import type { WeierstrassPoint } from '@noble/curves/abstract/weierstrass.js';
import { p384 } from '@noble/curves/nist.js';
import { numberToBytesBE } from '@noble/curves/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base64nopad, base64url } from '@scure/base';
import { type Recipient, Stanza } from 'age-encryption';
import {
  InvalidEphemeralKeyError,
  InvalidFileKeyLengthError
} from '#/data/errors';

const TAG_BYTES = 4;
const EPK_BYTES = 49;
const FILE_KEY_BYTES = 16;
const ENCRYPTED_FILE_KEY_BYTES = 32;
const P384_COORDINATE_BYTES = 48;
const NONCE_LENGTH = 12;
const RECIPIENT_PREFIX = 'keepassage384';
const STANZA_TAG = 'piv-p384';
const STANZA_KEY_LABEL = new TextEncoder().encode(STANZA_TAG);

function validatePublicKey(bytes: Uint8Array): WeierstrassPoint<bigint> | null {
  try {
    if (bytes.length !== EPK_BYTES || (bytes[0] !== 0x02 && bytes[0] !== 0x03))
      return null;

    const point = p384.Point.fromHex(Buffer.from(bytes).toString('hex'));

    return point;
  } catch {
    return null;
  }
}

class YubiKeyRecipient implements Recipient {
  private publicKey: Uint8Array;
  private serial: string | undefined;
  private tag: Uint8Array;
  private point: WeierstrassPoint<bigint>;

  constructor(config: { publicKey: string }) {
    const [prefix, encoded] = config.publicKey.split(':') as [string, string];

    if (
      !config.publicKey.startsWith(RECIPIENT_PREFIX) ||
      prefix.toLowerCase() !== RECIPIENT_PREFIX
    ) {
      throw Error('invalid yubiKey recipient');
    }

    this.publicKey = base64url.decode(encoded);
    const point = validatePublicKey(this.publicKey);
    if (!point) throw Error('invalid yubiKey recipient point');

    this.point = point;

    this.tag = sha256(this.publicKey).slice(0, TAG_BYTES);
  }

  async wrapFileKey(fileKey: Uint8Array): Promise<Stanza[]> {
    if (fileKey.length !== FILE_KEY_BYTES)
      throw new InvalidFileKeyLengthError(fileKey.length);

    const ephemeralPrivate = p384.utils.randomSecretKey();
    const ephemeralPublic = p384.getPublicKey(ephemeralPrivate, true);

    if (!validatePublicKey(ephemeralPublic))
      throw new InvalidEphemeralKeyError();

    const ephemeralScalar = p384.Point.Fn.fromBytes(ephemeralPrivate);
    const sharedPoint = this.point.multiply(ephemeralScalar);

    const sharedX = sharedPoint.toAffine().x;

    const sharedSecret = numberToBytesBE(sharedX, P384_COORDINATE_BYTES);

    const salt = new Uint8Array(ephemeralPublic.length + this.publicKey.length);
    salt.set(ephemeralPublic);
    salt.set(this.publicKey, ephemeralPublic.length);

    const key = hkdf(
      sha256,
      sharedSecret,
      salt,
      STANZA_KEY_LABEL,
      ENCRYPTED_FILE_KEY_BYTES
    );

    const stanzaArgs = [
      STANZA_TAG,
      base64nopad.encode(this.tag),
      base64nopad.encode(ephemeralPublic)
    ];

    if (this.serial) stanzaArgs.splice(2, 0, this.serial);

    const nonce = new Uint8Array(NONCE_LENGTH);

    const encryptedKey = chacha20poly1305(key, nonce).encrypt(fileKey);

    return [new Stanza(stanzaArgs, encryptedKey)];
  }
}

export { YubiKeyRecipient };
