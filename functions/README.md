# Notifications MGI avec Cloud Functions

Le fichier `index.js` crée une notification Firestore après les événements métier suivants : contrat envoyé, contrat signé, quittance créée, incident créé, message reçu et document reçu du locataire.

Les notifications utilisent un identifiant déterministe. Une relance du trigger ne crée donc pas de doublon.

## Déploiement contrôlé

Depuis la racine du dépôt :

```sh
npm --prefix functions install
firebase login
firebase use <id-du-projet-firebase>
firebase deploy --only functions
```

Le projet Firebase doit être associé à un compte de facturation compatible avec Cloud Functions. Cette étape peut générer des frais selon l’usage. Le code ne contient aucun secret et aucune opération de paiement n’est exécutée automatiquement.

Avant le déploiement :

```sh
firebase emulators:start --only firestore,functions
```

Tester d’abord avec deux comptes pilotes et vérifier que chaque notification contient le bon `uidDestinataire`.

## Compatibilité des anciennes données

Les anciennes données qui ne contiennent pas de UID sont résolues par la collection `users` et l’adresse e-mail. Les nouveaux documents peuvent progressivement recevoir `bailleurUid` et `locataireUid`. Les cas où l’e-mail ne correspond pas à un profil sont journalisés et aucune notification n’est créée.

La lecture et le marquage comme lu sont effectués par la PWA. Les règles Firestore interdisent au navigateur de créer ou de modifier le contenu d’une notification.
