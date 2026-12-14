const TEXT_ENCODER=new TextEncoder();
const TEXT_DECODER=new TextDecoder();

export const E2EE_ALGORITHM='ECDH-P256+AES-256-GCM';
export const E2EE_VERSION=1;
export const PBKDF2_ITERATIONS=210000;
export const MAX_E2EE_ENVELOPE_CHARS=12000;

function getSubtle(){
  const subtle=globalThis.crypto?.subtle;
  if(!subtle)throw new Error('Web Crypto API is required for end-to-end encryption.');
  return subtle;
}

function getRandomBytes(length){
  const buf=new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function bytesToBase64(bytes){
  const arr=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  if(typeof Buffer!=='undefined'){
    return Buffer.from(arr).toString('base64');
  }
  let binary='';
  for(let i=0;i<arr.length;i+=1){
    binary+=String.fromCharCode(arr[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(str){
  if(typeof str!=='string'||!str.length)throw new Error('Invalid base64 payload.');
  if(typeof Buffer!=='undefined'){
    const normalized=str.replace(/\s+/g,'');
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)||normalized.length%4!==0){
      throw new Error('Invalid base64 payload.');
    }
    return new Uint8Array(Buffer.from(normalized,'base64'));
  }
  const binary=atob(str);
  const out=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i+=1){
    out[i]=binary.charCodeAt(i);
  }
  return out;
}

export function isValidPublicKeyJwk(jwk){
  if(!jwk||typeof jwk!=='object')return false;
  return (
    jwk.kty==='EC'&&
    jwk.crv==='P-256'&&
    typeof jwk.x==='string'&&jwk.x.length>=32&&jwk.x.length<=128&&
    typeof jwk.y==='string'&&jwk.y.length>=32&&jwk.y.length<=128&&
    !('d' in jwk)
  );
}

export function sanitizePublicKeyJwk(jwk){
  if(!isValidPublicKeyJwk(jwk))throw new Error('Invalid ECDH P-256 public key.');
  return {kty:'EC',crv:'P-256',x:jwk.x,y:jwk.y};
}

export function isValidWrappedPrivateKeyBundle(bundle){
  if(!bundle||typeof bundle!=='object')return false;
  return (
    bundle.v===1&&
    bundle.kdf==='PBKDF2-SHA256'&&
    Number.isInteger(bundle.iterations)&&
    bundle.iterations>=100000&&
    typeof bundle.salt==='string'&&bundle.salt.length>=16&&bundle.salt.length<=256&&
    typeof bundle.iv==='string'&&bundle.iv.length>=12&&bundle.iv.length<=64&&
    typeof bundle.ct==='string'&&bundle.ct.length>=32&&bundle.ct.length<=4096
  );
}

export async function generateIdentityKeypair(){
  const subtle=getSubtle();
  const pair=await subtle.generateKey(
    {name:'ECDH',namedCurve:'P-256'},
    true,
    ['deriveKey','deriveBits']
  );
  const [publicRaw,privateKeyJwk]=await Promise.all([
    subtle.exportKey('jwk',pair.publicKey),
    subtle.exportKey('jwk',pair.privateKey)
  ]);
  const publicKey=sanitizePublicKeyJwk(publicRaw);
  const privateKey=await subtle.importKey(
    'jwk',
    privateKeyJwk,
    {name:'ECDH',namedCurve:'P-256'},
    false,
    ['deriveKey','deriveBits']
  );
  return {publicKey,privateKey,privateKeyJwk};
}

export async function importPublicKey(jwk){
  const subtle=getSubtle();
  const clean=sanitizePublicKeyJwk(jwk);
  return subtle.importKey(
    'jwk',
    {...clean,ext:true},
    {name:'ECDH',namedCurve:'P-256'},
    true,
    []
  );
}

async function derivePasswordWrappingKey(password,saltBytes,userId,iterations=PBKDF2_ITERATIONS){
  const subtle=getSubtle();
  const baseKey=await subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(String(password||'')),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const contextSalt=TEXT_ENCODER.encode(`ProjectCrew:privkey:v1:${String(userId||'')}`);
  const combinedSalt=new Uint8Array(saltBytes.length+contextSalt.length);
  combinedSalt.set(saltBytes,0);
  combinedSalt.set(contextSalt,saltBytes.length);
  return subtle.deriveKey(
    {name:'PBKDF2',salt:combinedSalt,iterations,hash:'SHA-256'},
    baseKey,
    {name:'AES-GCM',length:256},
    false,
    ['encrypt','decrypt']
  );
}

export async function wrapPrivateKeyWithPassword(privateKeyJwk,password,userId){
  if(!password)throw new Error('Password is required to protect your encryption key.');
  const subtle=getSubtle();
  const salt=getRandomBytes(16);
  const iv=getRandomBytes(12);
  const wrappingKey=await derivePasswordWrappingKey(password,salt,userId,PBKDF2_ITERATIONS);
  const aad=TEXT_ENCODER.encode(`ProjectCrew:privkey:v1:${String(userId||'')}`);
  const plaintext=TEXT_ENCODER.encode(JSON.stringify(privateKeyJwk));
  const ctBuf=await subtle.encrypt(
    {name:'AES-GCM',iv,additionalData:aad,tagLength:128},
    wrappingKey,
    plaintext
  );
  return {
    v:1,
    kdf:'PBKDF2-SHA256',
    iterations:PBKDF2_ITERATIONS,
    salt:bytesToBase64(salt),
    iv:bytesToBase64(iv),
    ct:bytesToBase64(new Uint8Array(ctBuf))
  };
}

export async function unwrapPrivateKeyWithPassword(bundle,password,userId){
  if(!isValidWrappedPrivateKeyBundle(bundle))throw new Error('Invalid encrypted private key bundle.');
  if(!password)throw new Error('Password is required to unlock your encryption key.');
  const subtle=getSubtle();
  const salt=base64ToBytes(bundle.salt);
  const iv=base64ToBytes(bundle.iv);
  const ct=base64ToBytes(bundle.ct);
  const wrappingKey=await derivePasswordWrappingKey(password,salt,userId,bundle.iterations);
  const aad=TEXT_ENCODER.encode(`ProjectCrew:privkey:v1:${String(userId||'')}`);
  const plainBuf=await subtle.decrypt(
    {name:'AES-GCM',iv,additionalData:aad,tagLength:128},
    wrappingKey,
    ct
  );
  const privateKeyJwk=JSON.parse(TEXT_DECODER.decode(plainBuf));
  const privateKey=await subtle.importKey(
    'jwk',
    privateKeyJwk,
    {name:'ECDH',namedCurve:'P-256'},
    false,
    ['deriveKey','deriveBits']
  );
  return {privateKey,privateKeyJwk};
}

export async function computeKeyFingerprint(publicKeyJwk){
  if(!isValidPublicKeyJwk(publicKeyJwk))return '';
  const subtle=getSubtle();
  const digest=await subtle.digest(
    'SHA-256',
    TEXT_ENCODER.encode(`${publicKeyJwk.x}:${publicKeyJwk.y}`)
  );
  const hex=[...new Uint8Array(digest).slice(0,6)]
    .map(b=>b.toString(16).padStart(2,'0').toUpperCase())
    .join('');
  return `${hex.slice(0,4)}-${hex.slice(4,8)}-${hex.slice(8,12)}`;
}

export async function generateRoomKey(){
  const subtle=getSubtle();
  return subtle.generateKey(
    {name:'AES-GCM',length:256},
    true,
    ['encrypt','decrypt']
  );
}

async function deriveRoomWrapAesKey(myPrivateKey,peerPublicKeyJwk,roomType,roomId,keyVersion){
  const subtle=getSubtle();
  const peerPub=await importPublicKey(peerPublicKeyJwk);
  const sharedBits=await subtle.deriveBits(
    {name:'ECDH',public:peerPub},
    myPrivateKey,
    256
  );
  const hkdfKey=await subtle.importKey('raw',sharedBits,'HKDF',false,['deriveKey']);
  const salt=TEXT_ENCODER.encode(`${roomType}:${roomId}:v${keyVersion}`);
  const info=TEXT_ENCODER.encode('ProjectCrew-E2EE-RoomKey-v1');
  return subtle.deriveKey(
    {name:'HKDF',hash:'SHA-256',salt,info},
    hkdfKey,
    {name:'AES-GCM',length:256},
    false,
    ['wrapKey','unwrapKey']
  );
}

export async function wrapRoomKeyForRecipient({
  roomKey,
  myPrivateKey,
  myPublicKey,
  recipientPublicKey,
  roomType,
  roomId,
  keyVersion
}){
  const subtle=getSubtle();
  const wrapAesKey=await deriveRoomWrapAesKey(
    myPrivateKey,
    recipientPublicKey,
    roomType,
    roomId,
    keyVersion
  );
  const iv=getRandomBytes(12);
  const aad=TEXT_ENCODER.encode(`wrap:${roomType}:${roomId}:v${keyVersion}`);
  const wrappedBuf=await subtle.wrapKey(
    'raw',
    roomKey,
    wrapAesKey,
    {name:'AES-GCM',iv,additionalData:aad,tagLength:128}
  );
  return {
    keyVersion,
    senderPublicKey:sanitizePublicKeyJwk(myPublicKey),
    iv:bytesToBase64(iv),
    wrappedKey:bytesToBase64(new Uint8Array(wrappedBuf))
  };
}

export async function unwrapRoomKeyFromEnvelope({
  wrappedEntry,
  myPrivateKey,
  roomType,
  roomId
}){
  const subtle=getSubtle();
  const keyVersion=Number(wrappedEntry?.keyVersion||wrappedEntry?.key_version||1);
  const senderPublicKey=wrappedEntry?.senderPublicKey||wrappedEntry?.sender_public_key;
  const iv=base64ToBytes(wrappedEntry?.iv);
  const wrappedBytes=base64ToBytes(wrappedEntry?.wrappedKey||wrappedEntry?.wrapped_key);
  const unwrapAesKey=await deriveRoomWrapAesKey(
    myPrivateKey,
    senderPublicKey,
    roomType,
    roomId,
    keyVersion
  );
  const aad=TEXT_ENCODER.encode(`wrap:${roomType}:${roomId}:v${keyVersion}`);
  return subtle.unwrapKey(
    'raw',
    wrappedBytes,
    unwrapAesKey,
    {name:'AES-GCM',iv,additionalData:aad,tagLength:128},
    {name:'AES-GCM',length:256},
    true,
    ['encrypt','decrypt']
  );
}

export function parseE2EEEnvelope(raw){
  if(typeof raw!=='string')return null;
  const trimmed=raw.trim();
  if(!trimmed.startsWith('{')||trimmed.length>MAX_E2EE_ENVELOPE_CHARS)return null;
  try{
    const obj=JSON.parse(trimmed);
    if(!obj||typeof obj!=='object'||Array.isArray(obj))return null;
    if(obj.e2ee!==E2EE_VERSION||obj.v!==E2EE_VERSION)return null;
    if(obj.alg!==E2EE_ALGORITHM)return null;
    if(!Number.isInteger(obj.kv)||obj.kv<1||obj.kv>1000000)return null;
    if(typeof obj.iv!=='string'||typeof obj.ct!=='string')return null;
    const ivBytes=base64ToBytes(obj.iv);
    const ctBytes=base64ToBytes(obj.ct);
    if(ivBytes.length!==12||ctBytes.length<17)return null;
    return obj;
  }catch{
    return null;
  }
}

export function isValidE2EEEnvelope(raw){
  return Boolean(parseE2EEEnvelope(raw));
}

export async function encryptRoomMessage({plaintext,roomKey,roomType,roomId,keyVersion}){
  const text=String(plaintext??'');
  if(!text.trim())throw new Error('Write a message first.');
  if(!roomKey)throw new Error('Room encryption key is not ready yet.');
  const subtle=getSubtle();
  const iv=getRandomBytes(12);
  const aad=TEXT_ENCODER.encode(`${roomType}:${roomId}:v${keyVersion}`);
  const ctBuf=await subtle.encrypt(
    {name:'AES-GCM',iv,additionalData:aad,tagLength:128},
    roomKey,
    TEXT_ENCODER.encode(text)
  );
  const envelope=JSON.stringify({
    e2ee:E2EE_VERSION,
    v:E2EE_VERSION,
    alg:E2EE_ALGORITHM,
    kv:Number(keyVersion),
    iv:bytesToBase64(iv),
    ct:bytesToBase64(new Uint8Array(ctBuf))
  });
  if(envelope.length>MAX_E2EE_ENVELOPE_CHARS){
    throw new Error('Encrypted message exceeds maximum allowed size.');
  }
  return envelope;
}

export async function decryptRoomMessage({envelopeBody,roomKeysByVersion,roomType,roomId}){
  const env=parseE2EEEnvelope(envelopeBody);
  if(!env){
    return {ok:false,errorCode:'not_e2ee',text:''};
  }
  const roomKey=roomKeysByVersion?.get(env.kv);
  if(!roomKey){
    return {ok:false,errorCode:'missing_key',keyVersion:env.kv,text:''};
  }
  try{
    const subtle=getSubtle();
    const iv=base64ToBytes(env.iv);
    const ct=base64ToBytes(env.ct);
    const aad=TEXT_ENCODER.encode(`${roomType}:${roomId}:v${env.kv}`);
    const plainBuf=await subtle.decrypt(
      {name:'AES-GCM',iv,additionalData:aad,tagLength:128},
      roomKey,
      ct
    );
    return {ok:true,keyVersion:env.kv,text:TEXT_DECODER.decode(plainBuf)};
  }catch{
    return {ok:false,errorCode:'decrypt_failed',keyVersion:env.kv,text:''};
  }
}
