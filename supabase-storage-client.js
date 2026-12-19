/* MGI — client de stockage Supabase
 * Ce fichier ne contient aucune clé secrète.
 * Il appelle une Edge Function qui vérifie le jeton Firebase avant tout accès.
 */
(function () {
  'use strict';

  const CONFIG = window.MGI_SUPABASE_CONFIG || {};
  const MAX_BYTES = 5 * 1024 * 1024;
  const ALLOWED_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
  let uploadInProgress = false;

  function requireConfig() {
    if (!CONFIG.functionUrl) {
      throw new Error('Stockage Supabase non configuré : URL de fonction absente.');
    }
  }

  function validateFile(file) {
    if (!(file instanceof File)) throw new Error('Fichier invalide.');
    if (!ALLOWED_TYPES.has(file.type)) {
      throw new Error('Format refusé. Utilisez un PDF, un JPG ou un PNG.');
    }
    if (file.size <= 0 || file.size > MAX_BYTES) {
      throw new Error('Fichier trop volumineux. La limite est de 5 Mo.');
    }
  }

  function safeName(name) {
    return String(name || 'document')
      .normalize('NFKC')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
  }

  function pathFor(uid, category, documentId, fileName) {
    if (!/^[A-Za-z0-9_-]{10,150}$/.test(String(uid || ''))) {
      throw new Error('Identifiant utilisateur invalide.');
    }
    const categories = new Set(['personnels', 'contrats', 'quittances', 'incidents']);
    if (!categories.has(category)) throw new Error('Catégorie de fichier invalide.');
    const id = String(documentId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    if (!id) throw new Error('Identifiant de document manquant.');
    return `users/${uid}/${category}/${id}/${safeName(fileName)}`;
  }

  async function firebaseToken() {
    if (!window.firebase || !firebase.auth || !firebase.auth().currentUser) {
      throw new Error('Vous devez être connecté pour envoyer un fichier.');
    }
    return firebase.auth().currentUser.getIdToken(true);
  }

  async function call(action, body, file) {
    requireConfig();
    const token = await firebaseToken();
    const form = new FormData();
    form.append('action', action);
    form.append('body', JSON.stringify(body || {}));
    if (file) form.append('file', file, file.name);

    let response = null;
    let networkError = null;
    // Réessayer avec le même chemin/documentId : l'upload côté serveur est idempotent.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetch(CONFIG.functionUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: form
        });
        networkError = null;
        break;
      } catch (error) {
        networkError = error;
        console.warn('MGI Storage network retry', attempt + 1, error);
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
      }
    }
    if (!response) {
      console.error('MGI Storage network error after retries:', networkError);
      throw new Error('Le transfert n’a pas pu joindre le serveur après plusieurs tentatives. Vérifiez votre réseau et la présence du fichier dans le coffre avant de recommencer.');
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || (response.status >= 500
      ? 'Le stockage est momentanément indisponible. Attendez quelques instants avant de réessayer.'
      : `Erreur de stockage (${response.status}).`));
    return result;
  }

  window.MGIStorage = {
    MAX_BYTES,
    ALLOWED_TYPES,
    pathFor,
    async upload({ uid, category, documentId, file }) {
      if (uploadInProgress) throw new Error('Un transfert est déjà en cours. Attendez sa fin avant d’envoyer un autre document.');
      validateFile(file);
      const path = pathFor(uid, category, documentId, file.name);
      uploadInProgress = true;
      try {
        const body = {
          path,
          mimeType: file.type,
          size: file.size,
          originalName: file.name
        };
        // La fonction Edge authentifie l'utilisateur et crée un lien d'upload
        // temporaire. Le binaire part ensuite directement vers Supabase Storage.
        const signed = await call('uploadUrl', body);
        if (!signed || !signed.signedUrl) {
          throw new Error('Supabase n’a pas fourni de lien d’envoi temporaire.');
        }
        let uploadResponse = null;
        let uploadError = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            uploadResponse = await fetch(signed.signedUrl, {
              method: 'PUT',
              headers: {
                'Content-Type': file.type,
                'x-upsert': 'true'
              },
              body: file
            });
            uploadError = null;
            break;
          } catch (error) {
            uploadError = error;
            console.warn('MGI direct Storage upload retry', attempt + 1, error);
            if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
          }
        }
        if (!uploadResponse) {
          console.error('MGI direct Storage upload failed:', uploadError);
          throw new Error('Le stockage direct n’a pas répondu après plusieurs tentatives. Vérifiez votre connexion puis réessayez.');
        }
        if (!uploadResponse.ok) {
          const detail = await uploadResponse.text().catch(() => '');
          console.error('MGI direct Storage HTTP error:', uploadResponse.status, detail);
          throw new Error('Supabase Storage a refusé le fichier (HTTP ' + uploadResponse.status + ').');
        }
        return { ok: true, path, size: file.size, mimeType: file.type };
      } finally {
        uploadInProgress = false;
      }
    },
    async download(path) {
      if (!String(path || '').startsWith('users/')) throw new Error('Chemin de fichier invalide.');
      requireConfig();
      const token = await firebaseToken();
      let response;
      try {
        response = await fetch(CONFIG.functionUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'download', body: { path } })
        });
      } catch (error) {
        console.error('MGI download request network error:', error);
        throw new Error('Connexion au serveur de téléchargement impossible. Vérifiez votre réseau puis réessayez.');
      }
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || `Échec du téléchargement (HTTP ${response.status}).`);
      }
      return await response.blob();
    },
    async signedUrl(path, expiresIn = 300) {
      if (!String(path || '').startsWith('users/')) throw new Error('Chemin de fichier invalide.');
      return call('signedUrl', { path, expiresIn });
    },
    async sharedUrl(documentId, expiresIn = 300) {
      if (!/^[A-Za-z0-9_-]{10,200}$/.test(String(documentId || ''))) {
        throw new Error('Identifiant de document invalide.');
      }
      return call('sharedUrl', { documentId, expiresIn });
    },
    async remove(path) {
      if (!String(path || '').startsWith('users/')) throw new Error('Chemin de fichier invalide.');
      return call('delete', { path });
    }
  };
})();
