import { createClient } from 'npm:@supabase/supabase-js@2';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'npm:jose@5';

const ALLOWED_ORIGINS = new Set([
  'https://arcenekoumba-bot.github.io',
  'https://mgi-gabon.pages.dev',
]);
const BUCKET = 'MGI documents';
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_SIGNED_URL_SECONDS = 900;
const projectId = Deno.env.get('FIREBASE_PROJECT_ID') || 'mgi-gabon';
const firebaseIssuer = `https://securetoken.google.com/${projectId}`;
const googleKeys = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

function corsHeadersFor(origin: string | null) {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, content-type, x-client-info, apikey',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

type FirebaseClaims = JWTPayload & {
  email?: string;
  email_verified?: boolean;
  firebase?: { sign_in_provider?: string };
};

type AuthenticatedUser = {
  uid: string;
  email: string;
  token: string;
};

class HttpError extends Error {
  public status: number;
  constructor(status: number, message: string) {
    super(message);
    // Supabase Storage can return status 0 on gateway/network timeouts.
    // A Response must always use a valid HTTP status.
    this.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
  }
}

function isTransientStorageError(error: unknown): boolean {
  const value = error as { status?: number; statusCode?: string | number; message?: string };
  const status = Number(value?.statusCode ?? value?.status);
  return [0, 408, 425, 429, 500, 502, 503, 504, 544].includes(status)
    || /timeout|timed out|temporar|connection|network/i.test(String(value?.message || ''));
}

async function uploadWithRetry(
  storage: ReturnType<typeof getStorage>,
  path: string,
  file: File,
  mimeType: string,
) {
  // The object path is tied to a single Firestore document ID. Retrying with
  // upsert=true makes a timeout retry idempotent instead of creating duplicates.
  // Même chemin à chaque tentative : upsert rend l'envoi répétable si la réponse réseau s'est perdue.
  let result = await storage.upload(path, file, { contentType: mimeType, upsert: true });
  if (!result.error) return result;

  if (!isTransientStorageError(result.error)) {
    throw new HttpError(400, result.error.message || 'Échec du téléversement.');
  }

  await new Promise((resolve) => setTimeout(resolve, 1200));
  result = await storage.upload(path, file, { contentType: mimeType, upsert: true });
  if (!result.error) return result;

  console.error('MGI Storage upload retry failed:', result.error);
  throw new HttpError(503, 'Le stockage répond trop lentement. Votre document n’a pas reçu de confirmation. Attendez quelques instants avant de réessayer.');
}

function json(data: unknown, status = 200, origin: string | null = null): Response {
  // Ne jamais transmettre un statut Storage invalide (ex. 0 lors d'une erreur réseau)
  // au constructeur Response, ce qui masque l'erreur initiale par une RangeError.
  const safeStatus = Number.isInteger(status) && status >= 200 && status <= 599 ? status : 500;
  return new Response(JSON.stringify(data), {
    status: safeStatus,
    headers: { ...corsHeadersFor(origin), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function cleanPath(value: unknown): string {
  if (typeof value !== 'string' || !/^users\/[A-Za-z0-9_-]{10,150}\/(personnels|contrats|quittances|incidents)\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9._-]{1,120}$/.test(value)) {
    throw new HttpError(400, 'Chemin de fichier refusé.');
  }
  return value;
}

function ownsPath(path: string, uid: string): boolean {
  return path.startsWith(`users/${uid}/`);
}

function validDocumentId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,150}$/.test(value);
}

function getStorage() {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  let secretKey = Deno.env.get('MGI_STORAGE_SECRET_KEY') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!secretKey) {
    try {
      secretKey = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default;
    } catch {
      secretKey = undefined;
    }
  }
  if (!supabaseUrl || !secretKey) throw new Error('Configuration Supabase Storage absente.');
  return createClient(supabaseUrl, secretKey).storage.from(BUCKET);
}

async function authenticate(req: Request): Promise<AuthenticatedUser> {
  const token = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) throw new HttpError(401, 'Authentification requise.');

  let payload: FirebaseClaims;
  try {
    const verified = await jwtVerify(token, googleKeys, { issuer: firebaseIssuer, audience: projectId });
    payload = verified.payload as FirebaseClaims;
  } catch {
    throw new HttpError(401, 'Jeton Firebase invalide ou expiré.');
  }

  if (typeof payload.sub !== 'string' || !payload.firebase) {
    throw new HttpError(401, 'Jeton Firebase invalide.');
  }
  if (payload.email_verified !== true || typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new HttpError(403, 'Une adresse e-mail vérifiée est obligatoire.');
  }

  return { uid: payload.sub, email: payload.email.trim().toLowerCase(), token };
}

async function firestoreDocument(user: AuthenticatedUser, collection: string, id: string) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${user.token}`, Accept: 'application/json' },
  });
  if (!response.ok) return null;
  return await response.json();
}

function stringField(doc: Record<string, any> | null, name: string): string {
  const value = doc?.fields?.[name]?.stringValue;
  return typeof value === 'string' ? value : '';
}

async function verifyDocumentOwnership(user: AuthenticatedUser, path: string) {
  const parts = path.split('/');
  const category = parts[2];
  const documentId = parts[3];

  // Les téléchargements actuels concernent les documents personnels et reçus.
  // Refuser les autres catégories tant que leur fiche Firestore de référence
  // n'est pas définie explicitement.
  if (category !== 'personnels') {
    throw new HttpError(403, 'Accès refusé : document non rattaché à une fiche vérifiable.');
  }

  const [personalDoc, receivedDoc] = await Promise.all([
    firestoreDocument(user, 'documentsPersonnels', documentId),
    firestoreDocument(user, 'documentsRecusBailleur', documentId),
  ]);

  const personalPath = stringField(personalDoc, 'cheminObjet');
  const personalOwner = stringField(personalDoc, 'proprietaireUid');
  const receivedPath = stringField(receivedDoc, 'cheminObjet');
  const receivedTenant = stringField(receivedDoc, 'locataireUid');

  const isPersonalOwner = !!personalDoc && personalPath === path && personalOwner === user.uid;
  const isReceivedDocumentOwner = !!receivedDoc && receivedPath === path && receivedTenant === user.uid;

  if (!isPersonalOwner && !isReceivedDocumentOwner) {
    throw new HttpError(403, 'Accès refusé : ce fichier ne correspond pas à un document appartenant à votre compte.');
  }
}

function requestedExpiry(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return 300;
  return Math.min(Math.max(Math.floor(number), 60), MAX_SIGNED_URL_SECONDS);
}

async function sniffMimeType(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const isPdf = bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-';
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  if (isPdf) return 'application/pdf';
  if (isJpeg) return 'image/jpeg';
  if (isPng) return 'image/png';
  throw new HttpError(400, 'Le contenu réel du fichier ne correspond pas à un format autorisé (PDF, JPEG ou PNG).');
}

async function createSharedUrl(user: AuthenticatedUser, documentId: unknown, expiresIn: unknown) {
  if (!validDocumentId(documentId)) throw new HttpError(400, 'Document partagé introuvable.');

  const document = await firestoreDocument(user, 'documentsRecusBailleur', documentId);
  if (!document) throw new HttpError(403, 'Document non accessible pour ce bailleur.');

  const bailleurEmail = stringField(document, 'bailleurEmail').toLowerCase();
  const locataireEmail = stringField(document, 'locataireEmail').toLowerCase();
  const locataireUid = stringField(document, 'locataireUid');
  const contractId = stringField(document, 'contratId');
  const sharedPath = stringField(document, 'cheminObjet');
  if (!bailleurEmail || bailleurEmail !== user.email || !locataireEmail || !locataireUid || !validDocumentId(contractId)) {
    throw new HttpError(403, 'Accès partagé refusé.');
  }

  const match = sharedPath.match(/^users\/([A-Za-z0-9_-]{10,150})\/personnels\/([A-Za-z0-9_-]{1,80})\/([A-Za-z0-9._-]{1,120})$/);
  if (!match || match[1] !== locataireUid || match[2] !== documentId) {
    throw new HttpError(403, 'Le fichier ne correspond pas au document partagé.');
  }

  const contract = await firestoreDocument(user, 'contrats', contractId);
  if (!contract
    || stringField(contract, 'statut') !== 'valide'
    || stringField(contract, 'bailleurEmail').toLowerCase() !== user.email
    || stringField(contract, 'locataireEmail').toLowerCase() !== locataireEmail
    || stringField(contract, 'locataireUid') !== locataireUid
    || stringField(contract, 'bailleurUid') !== user.uid) {
    throw new HttpError(403, 'Aucun contrat actif ne confirme ce partage.');
  }

  const storage = getStorage();
  const seconds = requestedExpiry(expiresIn);
  const { data, error } = await storage.createSignedUrl(sharedPath, seconds);
  if (error || !data?.signedUrl) throw new HttpError(404, 'Fichier introuvable ou indisponible.');
  return { ok: true, path: sharedPath, signedUrl: data.signedUrl, expiresIn: seconds };
}

Deno.serve(async (req: Request) => {
  let diagnosticStage = 'request-start';
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return new Response('Origine non autorisée.', { status: 403, headers: { 'Vary': 'Origin' } });
    }
    return new Response('ok', { headers: corsHeadersFor(origin) });
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return json({ error: 'Origine non autorisée.' }, 403, origin);
  }
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405, origin);

  try {
    diagnosticStage = 'firebase-authentication';
    const user = await authenticate(req);
    let action = '';
    let body: Record<string, unknown>;
    let uploadedFile: File | null = null;
    try {
      diagnosticStage = 'request-body-parsing';
      const contentType = req.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const payload = await req.json() as Record<string, unknown>;
        action = String(payload.action || '');
        body = (payload.body && typeof payload.body === 'object')
          ? payload.body as Record<string, unknown>
          : {};
      } else {
        const form = await req.formData();
        action = String(form.get('action') || '');
        body = JSON.parse(String(form.get('body') || '{}')) as Record<string, unknown>;
        const candidate = form.get('file');
        if (candidate instanceof File) uploadedFile = candidate;
      }
    } catch (error) {
      console.error('MGI request body parse error:', error);
      throw new HttpError(400, 'Corps de requête invalide (JSON ou formulaire attendu).');
    }
    diagnosticStage = `action-${action || 'missing'}`;
    if (action === 'sharedUrl') {
      const result = await createSharedUrl(user, body.documentId, body.expiresIn);
      return json(result, 200, origin);
    }

    if (!['upload', 'uploadUrl', 'download', 'signedUrl', 'delete'].includes(action)) {
      throw new HttpError(400, 'Action inconnue.');
    }

    diagnosticStage = 'path-validation';
    const path = cleanPath(body.path);
    if (!ownsPath(path, user.uid)) throw new HttpError(403, 'Accès refusé à ce document.');
    if (action === 'download' || action === 'signedUrl') {
      diagnosticStage = 'firestore-document-ownership-check';
      await verifyDocumentOwnership(user, path);
    }
    diagnosticStage = 'supabase-storage-client-init';
    const storage = getStorage();

    if (action === 'uploadUrl') {
      if (!Number.isFinite(Number(body.size)) || Number(body.size) <= 0 || Number(body.size) > MAX_BYTES) {
        throw new HttpError(400, 'Fichier trop volumineux (5 Mo maximum).');
      }
      const mimeType = String(body.mimeType || '');
      if (!['application/pdf', 'image/jpeg', 'image/png'].includes(mimeType)) {
        throw new HttpError(400, 'Format refusé. Utilisez un PDF, un JPG ou un PNG.');
      }
      diagnosticStage = 'storage-create-signed-upload-url';
      const { data, error } = await storage.createSignedUploadUrl(path, { upsert: true });
      if (error || !data?.signedUrl || !data?.token) {
        console.error('MGI signed upload URL error:', error);
        throw new HttpError(503, 'Impossible de préparer le transfert sécurisé.');
      }
      return json({ ok: true, path, signedUrl: data.signedUrl, token: data.token }, 200, origin);
    }

    if (action === 'upload') {
      const file = uploadedFile;
      if (!(file instanceof File)) throw new HttpError(400, 'Fichier manquant.');
      if (file.size <= 0 || file.size > MAX_BYTES) throw new HttpError(400, 'Fichier trop volumineux (5 Mo maximum).');
      const mimeType = await sniffMimeType(file);
      if (file.type && file.type !== mimeType) throw new HttpError(400, 'Le type MIME déclaré ne correspond pas au contenu du fichier.');
      diagnosticStage = 'storage-upload';
      await uploadWithRetry(storage, path, file, mimeType);
      return json({ ok: true, path, size: file.size, mimeType }, 200, origin);
    }

    if (action === 'download') {
      diagnosticStage = 'storage-download';
      const { data, error } = await storage.download(path);
      if (error || !data) {
        console.error('MGI Storage download error:', error);
        throw new HttpError(404, 'Fichier introuvable ou téléchargement indisponible.');
      }
      const extension = path.split('.').pop()?.toLowerCase() || '';
      const mimeType = extension === 'pdf' ? 'application/pdf' : extension === 'png' ? 'image/png' : 'image/jpeg';
      const safeName = path.split('/').pop() || 'document';
      return new Response(data, {
        status: 200,
        headers: {
          ...corsHeadersFor(origin),
          'Content-Type': mimeType,
          'Content-Disposition': `attachment; filename="${safeName.replace(/["\\\\]/g, '_')}"`,
          'Cache-Control': 'private, no-store',
        },
      });
    }

    if (action === 'signedUrl') {
      const seconds = requestedExpiry(body.expiresIn);
      diagnosticStage = 'storage-signed-url';
      const { data, error } = await storage.createSignedUrl(path, seconds);
      if (error || !data?.signedUrl) throw new HttpError(404, 'Fichier introuvable ou indisponible.');
      return json({ ok: true, path, signedUrl: data.signedUrl, expiresIn: seconds }, origin);
    }

    // La suppression physique est réservée au coffre personnel. Les fichiers
    // rattachés aux contrats, quittances ou incidents doivent rester traçables.
    diagnosticStage = 'storage-delete-path-policy';
    if (path.split('/')[2] !== 'personnels') {
      throw new HttpError(403, 'La suppression est réservée aux documents personnels. Les pièces liées aux contrats, quittances ou incidents doivent rester conservées.');
    }
    diagnosticStage = 'storage-delete';
    const { error } = await storage.remove([path]);
    if (error) throw new HttpError(400, error.message);
    return json({ ok: true, path }, origin);
  } catch (error) {
    console.error('MGI Storage diagnostic failure:', { stage: diagnosticStage, name: error instanceof Error ? error.name : typeof error, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
    if (error instanceof HttpError) return json({ error: error.message }, error.status, origin);
    return json({ error: 'Une erreur interne est survenue. Réessayez ou contactez l’administrateur.' }, 500, origin);
  }
});
