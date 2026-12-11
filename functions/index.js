const crypto = require('node:crypto');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onDocumentCreated, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { logger } = require('firebase-functions');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({
  region: 'europe-west1',
  maxInstances: 10
});

function cleanEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function text(value, fallback = '') {
  return String(value == null ? fallback : value);
}

function sourceDate(data) {
  return data.dateEmission || data.dateEnvoi || data.dateSoumission || data.dateSignature ||
    data.timestampClient || data.timestamp || data.date || '';
}

function hashId(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 40);
}

async function findUser({ uid, email }) {
  if (uid) {
    const direct = await db.collection('users').doc(uid).get();
    if (direct.exists) return { uid: direct.id, ...direct.data() };
  }
  const normalized = cleanEmail(email);
  if (!normalized) return null;
  const snapshot = await db.collection('users').where('email', '==', normalized).limit(2).get();
  if (snapshot.size === 1) {
    const doc = snapshot.docs[0];
    return { uid: doc.id, ...doc.data() };
  }
  return null;
}

async function createNotification({ recipientUid, recipientEmail, role, type, title, description, sourceCollection, sourceId, sourceDateValue }) {
  if (!recipientUid || !type || !sourceCollection || !sourceId) {
    logger.warn('Notification ignorée : destinataire ou source incomplet', {
      recipientUid, recipientEmail, type, sourceCollection, sourceId
    });
    return;
  }

  const deduplicationKey = `${type}:${sourceCollection}:${sourceId}:${recipientUid}`;
  const notificationId = hashId(deduplicationKey);
  const ref = db.collection('notifications').doc(notificationId);
  const existing = await ref.get();
  if (existing.exists) return;

  await ref.create({
    uidDestinataire: recipientUid,
    emailDestinataire: cleanEmail(recipientEmail),
    roleDestinataire: role || '',
    type,
    titre: text(title, 'Notification MGI'),
    description: text(description),
    sourceCollection,
    sourceId,
    deduplicationKey,
    lu: false,
    dateLecture: null,
    dateCreation: admin.firestore.FieldValue.serverTimestamp(),
    dateEvenement: text(sourceDateValue)
  });
}

async function notifyByIdentity({ uid, email, role, type, title, description, sourceCollection, sourceId, sourceDateValue }) {
  const user = await findUser({ uid, email });
  if (!user) {
    logger.warn('Utilisateur destinataire introuvable', { uid, email, sourceCollection, sourceId });
    return;
  }
  await createNotification({
    recipientUid: user.uid,
    recipientEmail: user.email || email,
    role: role || user.role,
    type,
    title,
    description,
    sourceCollection,
    sourceId,
    sourceDateValue
  });
}

exports.onContratEnAttenteCreated = onDocumentCreated('contratsEnAttente/{documentId}', async event => {
  const data = event.data.data();
  if (!data || data.statut !== 'en_attente_locataire') return;
  await notifyByIdentity({
    uid: data.locataireUid,
    email: data.locataireEmail,
    role: 'locataire',
    type: 'contrat_envoye',
    title: 'Nouveau contrat de bail',
    description: `Un contrat de bail vous a été envoyé par ${data.bailleur || 'votre bailleur'} pour signature.`,
    sourceCollection: 'contratsEnAttente',
    sourceId: event.params.documentId,
    sourceDateValue: sourceDate(data)
  });
});

exports.onContratCreated = onDocumentCreated('contrats/{documentId}', async event => {
  const data = event.data.data();
  if (!data || data.statut !== 'valide') return;
  await notifyByIdentity({
    uid: data.bailleurUid,
    email: data.bailleurEmail,
    role: 'bailleur',
    type: 'contrat_signe',
    title: 'Contrat signé',
    description: `Le contrat de ${data.locataire || data.locataireEmail || 'votre locataire'} est signé et actif.`,
    sourceCollection: 'contrats',
    sourceId: event.params.documentId,
    sourceDateValue: data.dateSignature || sourceDate(data)
  });
});

exports.onQuittanceCreated = onDocumentCreated('quittances/{documentId}', async event => {
  const data = event.data.data();
  if (!data) return;
  await notifyByIdentity({
    uid: data.locataireUid,
    email: data.locataireEmail,
    role: 'locataire',
    type: 'quittance',
    title: 'Quittance reçue',
    description: `Votre quittance${data.mois ? ` pour ${data.mois}` : ''} est disponible.`,
    sourceCollection: 'quittances',
    sourceId: event.params.documentId,
    sourceDateValue: sourceDate(data)
  });
});

exports.onIncidentCreated = onDocumentCreated('incidents/{documentId}', async event => {
  const data = event.data.data();
  if (!data) return;
  await notifyByIdentity({
    uid: data.bailleurUid,
    email: data.bailleurEmail,
    role: 'bailleur',
    type: 'incident',
    title: 'Nouvel incident signalé',
    description: `${data.element || data.description || 'Un incident'} a été signalé par ${data.locataire || data.locataireEmail || 'un locataire'}.`,
    sourceCollection: 'incidents',
    sourceId: event.params.documentId,
    sourceDateValue: sourceDate(data)
  });
});

exports.onIncidentUpdated = onDocumentUpdated('incidents/{documentId}', async event => {
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!after) return;
  const changed = ['statut', 'archive', 'dateMAJ', 'commentaireBailleur', 'modifieLe']
    .some(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
  if (!changed) return;
  await notifyByIdentity({
    uid: after.locataireUid,
    email: after.locataireEmail,
    role: 'locataire',
    type: 'statut_incident',
    title: 'Incident mis à jour',
    description: `${after.element || after.description || 'Votre incident'} est maintenant : ${after.statut || 'mis à jour'}.`,
    sourceCollection: 'incidents',
    sourceId: `${event.params.documentId}-update-${after.modifieLe || after.dateMAJ || after.statut || '1'}`,
    sourceDateValue: sourceDate(after)
  });
});

exports.onMessageCreated = onDocumentCreated('messages/{documentId}', async event => {
  const data = event.data.data();
  if (!data || !data.destinataire) return;
  const toLandlord = cleanEmail(data.destinataire) === 'bailleur';
  await notifyByIdentity({
    uid: toLandlord ? data.bailleurUid : data.locataireUid,
    email: toLandlord ? data.bailleurEmail : data.locataireEmail,
    role: toLandlord ? 'bailleur' : 'locataire',
    type: 'message',
    title: 'Nouveau message',
    description: `${data.auteur || (toLandlord ? data.locataireNom : data.bailleurNom) || 'Un interlocuteur'} vous a envoyé un message.`,
    sourceCollection: 'messages',
    sourceId: event.params.documentId,
    sourceDateValue: sourceDate(data)
  });
});

exports.onDocumentReceivedCreated = onDocumentCreated('documentsRecusBailleur/{documentId}', async event => {
  const data = event.data.data();
  if (!data) return;
  await notifyByIdentity({
    uid: data.bailleurUid,
    email: data.bailleurEmail,
    role: 'bailleur',
    type: 'document_recu',
    title: 'Document reçu du locataire',
    description: `${data.nomFichier || data.typeDoc || 'Un document'} a été transmis par ${data.locataireNom || data.locataireEmail || 'un locataire'}.`,
    sourceCollection: 'documentsRecusBailleur',
    sourceId: event.params.documentId,
    sourceDateValue: sourceDate(data)
  });
});
