# MGI-GABON — Plan de tests pilote public

## Statut
Préparation d'un pilote contrôlé. Ne pas annoncer encore une ouverture commerciale complète tant que les tests de sécurité, sauvegarde, authentification et paiements ne sont pas validés.

## Avant d'inviter des testeurs
- [ ] Vérifier le dernier déploiement Cloudflare Pages et la version publiée.
- [ ] Confirmer App Check désactivé dans le client et vérifier dans Firebase Console que Firestore/Storage ne sont pas en enforcement bloquant pendant le diagnostic.
- [ ] Faire une sauvegarde/export des données Firebase avant toute modification de règles ou données.
- [ ] Tester avec des comptes distincts bailleur, locataire et utilisateur non autorisé.
- [ ] Ne jamais utiliser de vrais documents d'identité, contrats ou coordonnées bancaires durant le pilote initial.
- [ ] Garder les paiements en mode test / non encaissés; ne pas présenter une transaction simulée comme un paiement réel.
- [ ] Vérifier les règles Firestore et Storage avec l'émulateur et relire les résultats GitHub Actions.
- [ ] Confirmer que la création de compte, connexion, vérification e-mail et récupération de mot de passe fonctionnent sur Android et navigateur.

## Scénarios minimum
1. Inscription et connexion; mauvais mot de passe; compte déjà existant; réseau coupé puis rétabli.
2. Bailleurs A/B : A ne peut pas lire ni modifier les annonces, contrats, documents ou paiements de B.
3. Locataires A/B : A ne peut pas lire ni modifier les données de B.
4. Contrat : création, affichage par les parties concernées, changements de statut et refus d'accès par un tiers.
5. Messagerie : participants autorisés seulement, contenu et pièces jointes privées.
6. Documents : upload, lecture autorisée, suppression et refus d'accès par un autre compte.
7. Paiement : affichage clair du statut test/en attente/échec; aucune quittance ne doit être émise sur simple clic sans confirmation fiable.
8. Connexion instable : les erreurs d'écriture sont visibles; aucune réussite trompeuse; reprise après reconnexion.
9. Mobile Android : navigation, formulaire, boutons, clavier, affichage responsive et retour arrière.
10. PWA : installation, mise à jour du cache et comportement hors ligne sans afficher des données privées obsolètes.

## Règles du pilote
- Inviter d'abord 5 à 10 testeurs de confiance, puis élargir progressivement après correction des incidents.
- Utiliser uniquement des données fictives et des comptes de test.
- Recueillir les bugs sans demander de mots de passe, codes PIN ou documents sensibles.
- Avoir un canal support et une procédure de désactivation/suppression des comptes de test.
- Revenir à une version précédente si une régression critique est constatée.

## Critères de lancement commercial
- Tests d'accès non autorisé réussis.
- Sauvegardes confirmées et stratégie de restauration vérifiée.
- Authentification et récupération de compte opérationnelles.
- Paiements réels intégrés et vérifiés avant toute annonce d'encaissement.
- Politique de confidentialité, conditions d'utilisation, support et traitement des données publiés.
- Contrôle des coûts Firebase/Cloudflare/Supabase et alertes de budget en place.
- Test pilote sans incident critique non résolu.

## Tests spécifiques au coffre Supabase (Edge Function MGI-storage-)
- [ ] Vérifier dans Supabase que la version active de la fonction correspond au code GitHub après déploiement.
- [ ] Sans jeton Firebase, refuser upload, téléchargement, lien signé, partage et suppression (401).
- [ ] Avec le jeton d'un autre compte, refuser un chemin `users/{UID-cible}/...` (403).
- [ ] Un bailleur ne peut obtenir un lien partagé que pour un document reçu qui lui est destiné et lié à un contrat valide.
- [ ] Un locataire ne peut pas supprimer un fichier rangé dans les catégories contrats, quittances ou incidents via l'action `delete`.
- [ ] Vérifier qu'un lien signé expire, que le fichier reste privé et qu'aucun URL public permanent n'est enregistré dans Firestore.
- [ ] Après un timeout d'upload, vérifier le fichier dans le coffre avant une nouvelle tentative pour éviter une fausse confirmation ou un doublon.
- [ ] Tester upload/download/suppression d'un document personnel de test et vérifier les erreurs réseau sur Android.
