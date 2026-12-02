# Durées d'actes vétérinaires

Site statique (HTML/CSS/JS, modules ES, **aucune étape de compilation**) hébergé sur GitHub Pages,
données dans Firebase Firestore, connexion Google. Interface entièrement en français.
L'utilisateur est vétérinaire et débutant en code : expliquer les étapes hors code (Firebase, GitHub) pas à pas.

## Structure
- `index.html` : squelette, fenêtre de saisie (`<dialog>`).
- `js/app.js` : état, rendu des vues (Historique, Statistiques, Réglages), saisie, chronomètre, graphiques Chart.js (CDN).
- `js/db.js` : seul fichier qui parle à Firebase (SDK 10.12.2 depuis gstatic). Écritures non attendues (hors ligne).
- `js/stats.js` : calculs purs (écart-type n−1, quantiles à interpolation linéaire, classes d'histogramme).
- `js/format.js` : formats durée « 45 min » / « 1 h 05 », dates fr-FR.
- `sw.js` + `manifest.webmanifest` : installation et hors ligne (réseau d'abord).
- `firestore.rules` : chaque utilisateur limité à `users/{uid}/**`.

## Modèle de données (`users/{uid}/…`)
- `categories` : `{ name, order }` (départ : consultation, chirurgie, preop).
- `acts` : `{ name, categoryId, targetMin|null, archived }`.
- `people` : `{ name, role: 'Vétérinaire'|'ASV', archived }`.
- `records` : `{ actId, personId, species: 'chien'|'chat'|'lapin', durationMin, date: Timestamp, createdAt }`.

## Choix validés avec l'utilisateur
- Un seul compte ; chaque durée est attribuée à une personne (vétérinaire ou ASV).
- Durée saisie en **heures + minutes** (heures vides = 0) ou au chronomètre ; date automatique, non demandée.
- Espèces : liste fixe Chien, Chat, Lapin.
- Aucun nom de client ou d'animal stocké.
- Archiver plutôt que supprimer les actes et les personnes (l'historique reste intact).

## Tester
`python -m http.server 8000` puis http://localhost:8000.
