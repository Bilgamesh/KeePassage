import crypto from 'node:crypto';
import { base64url } from '@scure/base';
import {
  type Card,
  CardDisposition,
  CardMode,
  Client,
  type Err,
  ReaderStatus
} from 'pcsc-mini';
import {
  AuthenticationFailedError,
  GenerateKeyFailedError,
  GetChallengeFailedError,
  GetMetadataFailedError,
  GetObjectFailedError,
  GetSerialNumberFailedError,
  InvalidChallengeLengthError,
  InvalidDigestLengthError,
  InvalidEpkLengthError,
  InvalidManagementKeyError,
  MissingObjectTagError,
  ObjectNotFoundError,
  PublicKeyNotFoundError,
  PutCertificateFailedError,
  ResponseTooShortError,
  SelectOtpFailedError,
  SelectPivFailedError,
  SignFailedError,
  VerifyPinFailedError
} from '#/data/errors';
import {
  encodeLength,
  extractEccPublicKeyP384,
  extractSignature,
  getNestedTlv,
  parseSimpleTlv,
  wrapCertificate
} from '#/service/tlv';
import {
  decryptManagementChallenge3DES,
  generateSelfSignedCertificate
} from '#/service/x509';
import { arraysEqual } from '#/utils/array';

const ALGORITHM = {
  TAG: 0x80,
  VALUE: { P384ECDH: 0x14 }
} as const;

const APDU_KEYS = {
  CLASS_BYTE: { STANDARD_COMMAND: 0x00 },
  INSTRUCTION: {
    GET_SERIAL: 0x01,
    SELECT: 0xa4,
    PIN: 0x20,
    GENERAL_AUTHENTICATE: 0x87,
    GET_DATA: 0xcb,
    GET_RESPONSE: 0xc0,
    GENERATE_ASYMMETRIC_KEY: 0x47,
    GET_METADATA: 0xf7,
    PUT_DATA: 0xdb
  },
  P1: {
    BY_AID: 0x04,
    BY_FID: 0x00,
    SERIAL: 0x10,
    P384ECDH: ALGORITHM.VALUE.P384ECDH,
    PUBLIC_KEY: 0x3f
  },
  P2: {
    FIRST: 0x00,
    PIN_SLOT: 0x80,
    PUBLIC_KEY: 0xff
  }
} as const;

const PIN_POLICY = {
  TAG: 0xaa,
  POLICY: { ALWAYS: 0x03 }
} as const;

const TOUCH_POLICY = {
  TAG: 0xab,
  POLICY: { ALWAYS: 0x02 }
} as const;

const STATUS_WORDS = {
  OK: 0x9000,
  BYTES_REMAINING: 0x61,
  NO_INPUT_DATA: 0x6285,
  VERIFY_FAILED_0: 0x63c0,
  VERIFY_FAILED_1: 0x63c1,
  VERIFY_FAILED_2: 0x63c2,
  VERIFY_FAILED_3: 0x63c3,
  WRONG_LENGTH: 0x6700,
  SECURITY_CONDITION_NOT_SATISFIED: 0x6982,
  AUTHENTICATION_BLOCKED: 0x6983,
  DATA_INVALID: 0x6984,
  CONDITIONS_NOT_SATISFIED: 0x6985,
  COMMAND_NOT_ALLOWED: 0x6986,
  INCORRECT_PARAMETERS: 0x6a80,
  FILE_NOT_FOUND: 0x6a82,
  RECORD_NOT_FOUND: 0x6a83,
  NO_SPACE: 0x6a84,
  REFERENCE_DATA_NOT_FOUND: 0x6a88,
  APPLET_SELECT_FAILED: 0x6999,
  INCORRECT_SLOT: 0x6b00,
  NOT_SUPPORTED: 0x6d00,
  COMMAND_ABORTED: 0x6f00,
  MEMORY_FAILURE: 0x6581,
  FUNCTION_NOT_SUPPORTED: 0x6a81,
  CLASS_NOT_SUPPORTED: 0x6e00
} as const;

const NOT_FOUND = [106, 130];
const EMPTY_CERT = [
  0x53, 0x07, 0x70, 0x00, 0x71, 0x01, 0x00, 0xfe, 0x00, 0x90, 0x00
];

type StatusWord = keyof typeof STATUS_WORDS | 'UNKNOWN';

const TAG_DYN_AUTH = 0x7c;

const KEY_PREFIX = 'keepassage384';

const RETIRED_SLOTS = [
  { index: 0, number: 1, objectId: 0x005fc10d, id: 0x82, name: 'R1' },
  { index: 1, number: 2, objectId: 0x005fc10e, id: 0x83, name: 'R2' },
  { index: 2, number: 3, objectId: 0x005fc10f, id: 0x84, name: 'R3' },
  { index: 3, number: 4, objectId: 0x005fc110, id: 0x85, name: 'R4' },
  { index: 4, number: 5, objectId: 0x005fc111, id: 0x86, name: 'R5' },
  { index: 5, number: 6, objectId: 0x005fc112, id: 0x87, name: 'R6' },
  { index: 6, number: 7, objectId: 0x005fc113, id: 0x88, name: 'R7' },
  { index: 7, number: 8, objectId: 0x005fc114, id: 0x89, name: 'R8' },
  { index: 8, number: 9, objectId: 0x005fc115, id: 0x8a, name: 'R9' },
  { index: 9, number: 10, objectId: 0x005fc116, id: 0x8b, name: 'R10' },
  { index: 10, number: 11, objectId: 0x005fc117, id: 0x8c, name: 'R11' },
  { index: 11, number: 12, objectId: 0x005fc118, id: 0x8d, name: 'R12' },
  { index: 12, number: 13, objectId: 0x005fc119, id: 0x8e, name: 'R13' },
  { index: 13, number: 14, objectId: 0x005fc11a, id: 0x8f, name: 'R14' },
  { index: 14, number: 15, objectId: 0x005fc11b, id: 0x90, name: 'R15' },
  { index: 15, number: 16, objectId: 0x005fc11c, id: 0x91, name: 'R16' },
  { index: 16, number: 17, objectId: 0x005fc11d, id: 0x92, name: 'R17' },
  { index: 17, number: 18, objectId: 0x005fc11e, id: 0x93, name: 'R18' },
  { index: 18, number: 19, objectId: 0x005fc11f, id: 0x94, name: 'R19' },
  { index: 19, number: 20, objectId: 0x005fc120, id: 0x95, name: 'R20' }
] as const;

type RetiredSlot = (typeof RETIRED_SLOTS)[number];

const DEFAULT_MANAGEMENT_KEY = new Uint8Array([
  0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x01, 0x02, 0x03, 0x04, 0x05,
  0x06, 0x07, 0x08, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08
]);

class YubiKeyClient {
  private card: Card;

  constructor(card: Card) {
    this.card = card;
  }

  private async transmit(
    header: { CLA: number; INS: number; P1: number; P2: number },
    data?: number[]
  ) {
    const extended = data && data.length > 255;

    const payload = extended
      ? [
          0x00,
          (data.length >> 8) & 0xff,
          data.length & 0xff,
          ...data,
          0x00,
          0x00
        ]
      : [(data ?? []).length, ...(data ?? [])];

    const resp = await this.card.transmit(
      data
        ? new Uint8Array([
            header.CLA,
            header.INS,
            header.P1,
            header.P2,
            ...payload
          ])
        : new Uint8Array([header.CLA, header.INS, header.P1, header.P2])
    );
    const sw = (resp[resp.length - 2]! << 8) | resp[resp.length - 1]!;
    return { sw, resp };
  }

  async selectYubicoOtp() {
    const { sw } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.SELECT,
        P1: APDU_KEYS.P1.BY_AID,
        P2: APDU_KEYS.P2.FIRST
      },
      [0xa0, 0x00, 0x00, 0x05, 0x27, 0x20, 0x01]
    );
    if (sw !== STATUS_WORDS.OK) throw new SelectOtpFailedError(sw);
  }

  async getSerialNumber() {
    const { sw, resp } = await this.transmit({
      CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      INS: APDU_KEYS.INSTRUCTION.GET_SERIAL,
      P1: APDU_KEYS.P1.SERIAL,
      P2: APDU_KEYS.P2.FIRST
    });
    if (sw !== STATUS_WORDS.OK) throw new GetSerialNumberFailedError(sw);
    const serial =
      (resp[0]! << 24) | (resp[1]! << 16) | (resp[2]! << 8) | resp[3]!;
    return serial >>> 0;
  }

  async selectPiv() {
    const { sw } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.SELECT,
        P1: APDU_KEYS.P1.BY_AID,
        P2: APDU_KEYS.P2.FIRST
      },
      [0xa0, 0x00, 0x00, 0x03, 0x08]
    );
    if (sw !== STATUS_WORDS.OK) throw new SelectPivFailedError(sw);
  }

  async verifyPin(pin: string) {
    const pinBytes = new TextEncoder().encode(pin);
    const { sw } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.PIN,
        P1: APDU_KEYS.P1.BY_FID,
        P2: APDU_KEYS.P2.PIN_SLOT
      },
      Array.from(pinBytes)
    );
    if (sw !== STATUS_WORDS.OK) throw new VerifyPinFailedError(sw);
  }

  async P384ECDH(epkBytes: Uint8Array, slot: number) {
    if (epkBytes.length !== 97) throw new InvalidEpkLengthError();

    const tlv82 = [0x82, 0x00];
    const len85 = encodeLength(epkBytes.length);
    const tlv85 = [0x85, ...len85, ...epkBytes];
    const innerValue = [...tlv82, ...tlv85];
    const len7c = encodeLength(innerValue.length);
    const tlv7c = [TAG_DYN_AUTH, ...len7c, ...innerValue];

    const { resp } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.GENERAL_AUTHENTICATE,
        P1: APDU_KEYS.P1.P384ECDH,
        P2: slot
      },
      tlv7c
    );
    return resp;
  }

  async getPublicKey(slot: number) {
    let { resp } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.GET_DATA,
        P1: APDU_KEYS.P1.PUBLIC_KEY,
        P2: APDU_KEYS.P2.PUBLIC_KEY
      },
      [0x5c, 0x03, (slot >> 16) & 0xff, (slot >> 8) & 0xff, slot & 0xff]
    );

    if (arraysEqual([...resp], NOT_FOUND)) return null;
    if (arraysEqual([...resp], EMPTY_CERT)) return null;

    const data = [...resp.slice(0, -2)];

    while (true) {
      const sw1 = resp.at(-2)!;
      const sw2 = resp.at(-1)!;
      if (sw1 !== STATUS_WORDS.BYTES_REMAINING) break;

      const le = sw2 === 0x00 ? 256 : sw2;
      const getResponse = new Uint8Array([
        APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        APDU_KEYS.INSTRUCTION.GET_RESPONSE,
        APDU_KEYS.P1.BY_FID,
        APDU_KEYS.P2.FIRST,
        le
      ]);
      resp = await this.card.transmit(getResponse);
      data.push(...resp.slice(0, -2));
    }

    const { xBytes } = extractEccPublicKeyP384(data);

    if (!xBytes && data.length > 0) return '';
    if (!xBytes) return null;

    return `${KEY_PREFIX}:${base64url.encode(
      new Uint8Array([0x02, ...xBytes])
    )}`;
  }

  async authenticateMgmKey(key: Uint8Array<ArrayBuffer> | null) {
    if (!key) {
      console.log(
        'PIN-protected management key not found. Falling back to the default key.'
      );
      key = DEFAULT_MANAGEMENT_KEY;
    }
    const ALGORITHM_ID = 0x03;
    const KEY_CARDMGM = 0x9b;

    const firstApdu = {
      CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      INS: APDU_KEYS.INSTRUCTION.GENERAL_AUTHENTICATE,
      P1: ALGORITHM_ID,
      P2: KEY_CARDMGM
    };

    const firstData = [TAG_DYN_AUTH, 0x02, 0x80, 0x00];

    const { sw: sw1, resp: resp1 } = await this.transmit(firstApdu, firstData);

    if (sw1 !== STATUS_WORDS.OK) throw new GetChallengeFailedError(sw1);

    const resp1len = resp1.length;
    if (resp1len < 12) throw new ResponseTooShortError(resp1len);

    const cardChallengeDecrypted = decryptManagementChallenge3DES(
      key,
      resp1.slice(4, 12)
    );
    const challengeLen = cardChallengeDecrypted.length;

    if (challengeLen !== 8) throw new InvalidChallengeLengthError(challengeLen);

    const hostChallenge = new Uint8Array(8);
    crypto.getRandomValues(hostChallenge);

    const secondData = [
      TAG_DYN_AUTH,
      20,
      0x80,
      8,
      ...cardChallengeDecrypted,
      0x81,
      8,
      ...hostChallenge
    ];

    const secondApdu = {
      CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      INS: APDU_KEYS.INSTRUCTION.GENERAL_AUTHENTICATE,
      P1: ALGORITHM_ID,
      P2: KEY_CARDMGM
    };

    const { sw: sw2, resp: resp2 } = await this.transmit(
      secondApdu,
      secondData
    );

    if (sw2 !== STATUS_WORDS.OK) throw new AuthenticationFailedError(sw2);

    const cardResponse = decryptManagementChallenge3DES(
      key,
      resp2.slice(4, 12)
    );

    for (let i = 0; i < cardResponse.length; i++)
      if (cardResponse[i] !== hostChallenge[i])
        throw new InvalidManagementKeyError();
  }

  async generateKey(slot: number) {
    const algoTlv = [ALGORITHM.TAG, 0x01, ALGORITHM.VALUE.P384ECDH];
    const pinTlv = [PIN_POLICY.TAG, 0x01, PIN_POLICY.POLICY.ALWAYS];
    const touchTlv = [TOUCH_POLICY.TAG, 0x01, TOUCH_POLICY.POLICY.ALWAYS];

    const innerData = [...algoTlv, ...pinTlv, ...touchTlv];
    const inData = [0xac, innerData.length, ...innerData];

    const header = {
      CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      INS: APDU_KEYS.INSTRUCTION.GENERATE_ASYMMETRIC_KEY,
      P1: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      P2: slot
    };

    const { sw } = await this.transmit(header, inData);

    if (sw !== STATUS_WORDS.OK) throw new GenerateKeyFailedError(sw);
  }

  async sign(slot: number, digest: Uint8Array) {
    if (digest.length > 32) throw new InvalidDigestLengthError(digest.length);
    const lenBytes = encodeLength(digest.length);
    const inner = [0x82, 0x00, 0x81, ...lenBytes, ...digest];
    const outer = [0x7c, ...encodeLength(inner.length), ...inner];
    const { sw, resp } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.GENERAL_AUTHENTICATE,
        P1: APDU_KEYS.P1.P384ECDH,
        P2: slot
      },
      outer
    );
    if (sw !== STATUS_WORDS.OK) throw new SignFailedError(sw);
    return extractSignature(resp);
  }

  async writeCertificate(slotObject: number, certDer: Uint8Array) {
    const wrapped = wrapCertificate(certDer);
    const payload = new Uint8Array([
      0x5c,
      0x03,
      (slotObject >> 16) & 0xff,
      (slotObject >> 8) & 0xff,
      slotObject & 0xff,
      0x53,
      ...encodeLength(wrapped.length),
      ...wrapped
    ]);
    const { sw } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.PUT_DATA,
        P1: APDU_KEYS.P1.PUBLIC_KEY,
        P2: APDU_KEYS.P2.PUBLIC_KEY
      },
      Array.from(payload)
    );

    if (sw !== STATUS_WORDS.OK) throw new PutCertificateFailedError(sw);
  }

  async generateSelfSignedCertificate(options: {
    slot: number;
    authenticate: () => Promise<void>;
  }) {
    const { publicKey } = await this.getMetadata(options.slot);
    if (!publicKey) throw new PublicKeyNotFoundError();
    return generateSelfSignedCertificate({
      publicKey,
      sign: async (digest) => {
        await options.authenticate();
        return await this.sign(options.slot, digest);
      }
    });
  }

  async getMetadata(slot: number) {
    const { sw, resp } = await this.transmit({
      CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
      INS: APDU_KEYS.INSTRUCTION.GET_METADATA,
      P1: APDU_KEYS.P1.BY_FID,
      P2: slot
    });
    if (sw !== STATUS_WORDS.OK) throw new GetMetadataFailedError(sw);
    const tlv = parseSimpleTlv(resp.slice(0, -2));
    const publicKey = tlv.get(0x04) ?? null;
    return { publicKey };
  }

  async getObject(objectId: number) {
    const data = [
      0x5c,
      0x03,
      (objectId >> 16) & 0xff,
      (objectId >> 8) & 0xff,
      objectId & 0xff
    ];
    let { sw, resp } = await this.transmit(
      {
        CLA: APDU_KEYS.CLASS_BYTE.STANDARD_COMMAND,
        INS: APDU_KEYS.INSTRUCTION.GET_DATA,
        P1: APDU_KEYS.P1.PUBLIC_KEY,
        P2: APDU_KEYS.P2.PUBLIC_KEY
      },
      data
    );

    const chunks: number[] = [...resp.slice(0, -2)];

    while (sw >> 8 === 0x61) {
      const le = sw & 0xff;
      const getResponse = new Uint8Array([
        0x00,
        0xc0,
        0x00,
        0x00,
        le === 0 ? 0x00 : le
      ]);
      resp = await this.card.transmit(getResponse);
      sw = (resp[resp.length - 2]! << 8) | resp[resp.length - 1]!;
      chunks.push(...resp.slice(0, -2));
    }

    if (sw === STATUS_WORDS.FILE_NOT_FOUND)
      throw new ObjectNotFoundError(objectId, sw);
    if (sw !== STATUS_WORDS.OK) throw new GetObjectFailedError(objectId, sw);
    const tlv = parseSimpleTlv(new Uint8Array(chunks));
    const object = tlv.get(0x53);
    if (!object) throw new MissingObjectTagError(0x53);
    return object;
  }

  async getProtectedMgmtKey() {
    try {
      const object = await this.getObject(0x005fc109);
      return getNestedTlv(object, 0x88, 0x89) as Uint8Array<ArrayBuffer>;
    } catch (err) {
      if (err instanceof ObjectNotFoundError) return null;
      throw err;
    }
  }
}

function withYubiKeyClient(
  callback: (yubiKey: YubiKeyClient) => Promise<void> | void,
  onError: (error: Err | Error | string | unknown) => Promise<void> | void
) {
  let started = false;
  const client = new Client()
    .on('reader', (reader) => {
      reader.on('change', async (status) => {
        let card: Card | null = null;
        try {
          if (!status.has(ReaderStatus.PRESENT)) return;
          if (status.hasAny(ReaderStatus.MUTE, ReaderStatus.IN_USE)) return;
          if (started) return;
          started = true;
          card = await reader.connect(CardMode.SHARED);
          const yubiKey = new YubiKeyClient(card);
          await callback(yubiKey);
          await card.disconnect(CardDisposition.RESET);
          client.stop();
        } catch (error) {
          onError(error);
          card?.disconnect(CardDisposition.RESET);
        }
      });
    })
    .on('error', onError)
    .start();
}

function findStatusWord(code: number): StatusWord {
  for (const key in STATUS_WORDS) {
    if (!Object.hasOwn(STATUS_WORDS, key)) continue;
    const value = STATUS_WORDS[key as keyof typeof STATUS_WORDS];
    if (value === code) return key as StatusWord;
  }
  return 'UNKNOWN';
}

export {
  findStatusWord,
  RETIRED_SLOTS,
  type RetiredSlot,
  STATUS_WORDS,
  type StatusWord,
  withYubiKeyClient,
  YubiKeyClient
};
