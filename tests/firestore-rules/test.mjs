import fs from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, where, setDoc, updateDoc, addDoc, deleteDoc } from 'firebase/firestore';

const projectId = 'demo-mgi-security';
const env = await initializeTestEnvironment({
  projectId,
  firestore: { rules: fs.readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') },
});

const landlordUid = 'landlordUID000000000001';
const tenantUid = 'tenantUID00000000000001';
const outsiderUid = 'outsiderUID0000000000001';
const unverifiedUid = 'unverifiedUID00000000001';
const landlord = { email: 'bailleur@example.test', email_verified: true };
const tenant = { email: 'locataire@example.test', email_verified: true };
const outsider = { email: 'autre@example.test', email_verified: true };
const unverified = { email: 'nonverifie@example.test', email_verified: false };
const contractId = 'contract123';
const pendingId = 'pending123';
const contract = {
  statut: 'valide',
  bailleurEmail: landlord.email,
  bailleurUid: landlordUid,
  locataireEmail: tenant.email,
  locataireUid: tenantUid,
};

try {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'contrats', contractId), contract);
    await setDoc(doc(db, 'contratsEnAttente', pendingId), {
      statut: 'en_attente_locataire', bailleurEmail: landlord.email,
      bailleurUid: landlordUid, locataireEmail: tenant.email,
    });
    await setDoc(doc(db, 'incidents', 'incident123'), {
      statut: 'Ouvert', bailleurEmail: landlord.email, locataireEmail: tenant.email,
      contratId: contractId, locataireUid: tenantUid,
    });
    await setDoc(doc(db, 'quittances', 'receipt123'), {
      bailleurEmail: landlord.email, locataireEmail: tenant.email, contratId: contractId,
      montant: 1000, reference: 'TEST-RECEIPT-123',
    });
    await setDoc(doc(db, 'notifications', 'notifTenant'), { uidDestinataire: tenantUid, lu: false, titre: 'Test' });
    await setDoc(doc(db, 'users', tenantUid), { email: tenant.email, role: 'locataire', nom: 'Locataire Test' });
  });

  const bdb = env.authenticatedContext(landlordUid, landlord).firestore();
  const tdb = env.authenticatedContext(tenantUid, tenant).firestore();
  const odb = env.authenticatedContext(outsiderUid, outsider).firestore();
  const udb = env.authenticatedContext(unverifiedUid, unverified).firestore();

  // Profils : accès individuel et rôle protégé contre l'auto-promotion.
  await assertSucceeds(getDoc(doc(tdb, 'users', tenantUid)));
  await assertFails(getDoc(doc(odb, 'users', tenantUid)));
  await assertSucceeds(updateDoc(doc(tdb, 'users', tenantUid), { nom: 'Nom modifié' }));
  await assertFails(updateDoc(doc(tdb, 'users', tenantUid), { role: 'admin' }));
  await assertFails(setDoc(doc(odb, 'users', outsiderUid), { email: outsider.email, role: 'admin' }));

  // Notifications : seul le destinataire peut lire et marquer comme lu.
  await assertSucceeds(getDoc(doc(tdb, 'notifications', 'notifTenant')));
  await assertFails(getDoc(doc(odb, 'notifications', 'notifTenant')));
  await assertFails(addDoc(collection(tdb, 'notifications'), { uidDestinataire: tenantUid, lu: false }));
  await assertSucceeds(updateDoc(doc(tdb, 'notifications', 'notifTenant'), { lu: true }));
  await assertFails(updateDoc(doc(tdb, 'notifications', 'notifTenant'), { titre: 'Falsifié' }));
  await assertFails(deleteDoc(doc(odb, 'notifications', 'notifTenant')));

  await assertSucceeds(getDoc(doc(tdb, 'contrats', contractId)));
  await assertFails(getDoc(doc(odb, 'contrats', contractId)));
  // Les contrats définitifs sont des archives immuables : aucun participant ne les efface.
  await assertFails(deleteDoc(doc(bdb, 'contrats', contractId)));
  await assertFails(deleteDoc(doc(tdb, 'contrats', contractId)));
  // Une quittance émise reste traçable et ne peut être supprimée par le bailleur.
  await assertSucceeds(getDoc(doc(bdb, 'quittances', 'receipt123')));
  await assertFails(deleteDoc(doc(bdb, 'quittances', 'receipt123')));
  await assertFails(getDoc(doc(udb, 'contrats', contractId)));

  await assertSucceeds(setDoc(doc(tdb, 'contrats', 'accepted456'), {
    ...contract, contratAttenteId: pendingId,
    signatureLocataire: 'sig-tenant', signatureBailleur: 'sig-landlord',
  }));
  await assertFails(setDoc(doc(odb, 'contrats', 'forged456'), {
    ...contract, contratAttenteId: pendingId,
    signatureLocataire: 'sig-other', signatureBailleur: 'sig-landlord',
    locataireEmail: outsider.email, locataireUid: outsiderUid,
  }));
  await assertFails(updateDoc(doc(tdb, 'contrats', contractId), { locataireEmail: outsider.email }));

  const msg = {
    auteurEmail: tenant.email, locataireEmail: tenant.email,
    bailleurEmail: landlord.email, contratId: contractId, texte: 'Bonjour', lu: false,
  };
  const msgRef = await assertSucceeds(addDoc(collection(tdb, 'messages'), msg));
  await assertFails(addDoc(collection(odb, 'messages'), {
    ...msg, auteurEmail: outsider.email, locataireEmail: outsider.email,
  }));
  await assertFails(updateDoc(doc(tdb, 'messages', msgRef.id), { texte: 'contenu modifié après envoi' }));
  await assertSucceeds(updateDoc(doc(bdb, 'messages', msgRef.id), { lu: true }));
  await assertFails(updateDoc(doc(bdb, 'messages', msgRef.id), { locataireEmail: outsider.email }));
  await assertSucceeds(getDocs(query(collection(bdb, 'messages'), where('bailleurEmail', '==', landlord.email))));

  // Listes multi-dossiers : les requêtes doivent être limitées au compte/participant.
  // Firestore ne filtre pas les résultats selon les règles : une requête trop large échoue.
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'contrats', 'contractOther'), {
      statut: 'valide', bailleurEmail: 'autre-bailleur@example.test',
      bailleurUid: outsiderUid, locataireEmail: 'autre-locataire@example.test',
      locataireUid: 'otherTenantUID000000000001'
    });
    await setDoc(doc(db, 'incidents', 'incidentOther'), {
      statut: 'Ouvert', bailleurEmail: 'autre-bailleur@example.test',
      locataireEmail: 'autre-locataire@example.test',
      contratId: 'contractOther', locataireUid: 'otherTenantUID000000000001'
    });
    await setDoc(doc(db, 'documentsRecusBailleur', 'documentOther'), {
      bailleurEmail: 'autre-bailleur@example.test', locataireEmail: 'autre-locataire@example.test',
      locataireUid: 'otherTenantUID000000000001', contratId: 'contractOther',
      fournisseurStockage: 'firebase', cheminObjet: 'test/fichier.pdf'
    });
    await setDoc(doc(db, 'messages', 'messageOther'), {
      auteurEmail: 'autre-locataire@example.test', locataireEmail: 'autre-locataire@example.test',
      bailleurEmail: 'autre-bailleur@example.test', contratId: 'contractOther',
      texte: 'Message privé de test', lu: false
    });
    await setDoc(doc(db, 'quittances', 'receiptOther'), {
      bailleurEmail: 'autre-bailleur@example.test', locataireEmail: 'autre-locataire@example.test',
      contratId: 'contractOther', montant: 500, reference: 'OTHER-TEST'
    });
  });

  await assertSucceeds(getDocs(query(collection(tdb, 'contrats'), where('locataireEmail', '==', tenant.email))));
  await assertFails(getDocs(collection(tdb, 'contrats')));
  await assertSucceeds(getDocs(query(collection(bdb, 'contrats'), where('bailleurEmail', '==', landlord.email))));
  await assertFails(getDocs(collection(bdb, 'contrats')));

  await assertSucceeds(getDocs(query(collection(tdb, 'incidents'), where('locataireEmail', '==', tenant.email))));
  await assertFails(getDocs(collection(tdb, 'incidents')));
  await assertSucceeds(getDocs(query(collection(bdb, 'incidents'), where('bailleurEmail', '==', landlord.email))));
  await assertFails(getDocs(collection(bdb, 'incidents')));

  await assertSucceeds(getDocs(query(collection(bdb, 'documentsRecusBailleur'), where('bailleurEmail', '==', landlord.email))));
  await assertFails(getDocs(collection(bdb, 'documentsRecusBailleur')));
  await assertSucceeds(getDocs(query(collection(tdb, 'messages'), where('locataireEmail', '==', tenant.email))));
  await assertFails(getDocs(collection(tdb, 'messages')));
  await assertSucceeds(getDocs(query(collection(bdb, 'quittances'), where('bailleurEmail', '==', landlord.email))));
  await assertFails(getDocs(collection(bdb, 'quittances')));


  await assertSucceeds(addDoc(collection(tdb, 'paiements'), {
    bailleurEmail: landlord.email, locataireEmail: tenant.email, contratId: contractId,
    origine: 'mobile_money_locataire', statut: 'En attente', montant: 1000,
  }));
  await assertFails(addDoc(collection(tdb, 'paiements'), {
    bailleurEmail: landlord.email, locataireEmail: tenant.email, contratId: contractId,
    origine: 'mobile_money_locataire', statut: 'À Jour', montant: 1000,
  }));
  await assertFails(addDoc(collection(tdb, 'paiements'), {
    bailleurEmail: outsider.email, locataireEmail: tenant.email, contratId: contractId,
    origine: 'mobile_money_locataire', statut: 'En attente', montant: 1000,
  }));

  await assertSucceeds(setDoc(doc(tdb, 'documentsPersonnels', 'personal123'), {
    proprietaireUid: tenantUid, proprietaireEmail: tenant.email,
    fournisseurStockage: 'supabase',
    cheminObjet: `users/${tenantUid}/personnels/personal123/attestation.pdf`,
  }));
  await assertFails(setDoc(doc(tdb, 'documentsPersonnels', 'forged123'), {
    proprietaireUid: tenantUid, proprietaireEmail: tenant.email,
    fournisseurStockage: 'supabase',
    cheminObjet: `users/${outsiderUid}/personnels/forged123/attestation.pdf`,
  }));
  await assertSucceeds(getDocs(query(collection(tdb, 'documentsPersonnels'), where('proprietaireEmail', '==', tenant.email))));

  await assertSucceeds(addDoc(collection(tdb, 'signaturesLocataire'), {
    locataireEmail: tenant.email, signatureImage: 'signature', dateSig: '19/11/2026',
  }));
  await assertFails(addDoc(collection(tdb, 'signaturesLocataire'), {
    locataireEmail: tenant.email, bailleurEmail: outsider.email, contratId: contractId,
    signatureImage: 'signature', dateSig: '19/11/2026',
  }));

  await assertSucceeds(setDoc(doc(tdb, 'documentsRecusBailleur', 'shared123'), {
    bailleurEmail: landlord.email, locataireEmail: tenant.email, locataireUid: tenantUid,
    contratId: contractId, fournisseurStockage: 'supabase',
    cheminObjet: `users/${tenantUid}/personnels/shared123/justificatif.pdf`,
  }));
  await assertFails(setDoc(doc(tdb, 'documentsRecusBailleur', 'shared456'), {
    bailleurEmail: outsider.email, locataireEmail: tenant.email, locataireUid: tenantUid,
    contratId: contractId, fournisseurStockage: 'supabase',
    cheminObjet: `users/${tenantUid}/personnels/shared456/justificatif.pdf`,
  }));
  await assertSucceeds(getDocs(query(collection(bdb, 'documentsRecusBailleur'), where('bailleurEmail', '==', landlord.email))));
  await assertSucceeds(addDoc(collection(bdb, 'immeubles'), {
    nom: 'Immeuble test', bailleurEmail: landlord.email, bailleurUid: landlordUid,
  }));
  await assertSucceeds(getDocs(query(collection(bdb, 'immeubles'), where('bailleurEmail', '==', landlord.email))));

  await assertSucceeds(updateDoc(doc(bdb, 'incidents', 'incident123'), { statut: 'En cours' }));
  await assertFails(updateDoc(doc(bdb, 'incidents', 'incident123'), { locataireEmail: outsider.email }));
  await assertSucceeds(addDoc(collection(bdb, 'documentsLocataire'), {
    type: 'statut_incident', bailleurEmail: landlord.email,
    locataireEmail: tenant.email, incidentId: 'incident123', statut: 'En cours',
  }));
  await assertFails(addDoc(collection(odb, 'documentsLocataire'), {
    type: 'statut_incident', bailleurEmail: outsider.email,
    locataireEmail: tenant.email, incidentId: 'incident123', statut: 'En cours',
  }));

  console.log('PASS: règles Firestore — autorisations et refus testés.');
} finally {
  await env.cleanup();
}
