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
- `people` : `{ name, role: 'Vétérinaire'|'ASV', archived, isDefault }` (une seule `isDefault: true`).
- `records` : `{ actId, personId, species: 'chien'|'chat'|'lapin', durationSec, pauseSec?, parts?, pauses?, date: Timestamp, createdAt }`.
  `durationSec` = temps effectif (sans pauses), base de toutes les statistiques. `pauseSec` = total des pauses.
  `parts` / `pauses` = secondes de chaque partie et de chaque pause (chronomètre, seulement si ≥ 2 parties) ;
  supprimés si l'utilisateur corrige ensuite la durée ou la pause à la main (le détail ne serait plus juste).
  Les toutes premières durées ont `durationMin` (minutes) au lieu de `durationSec` : converties à la lecture
  (`app.js`, écoute de `records`) ; une modification remplace `durationMin` par `durationSec`.

## Choix validés avec l'utilisateur
- Un seul compte ; chaque durée est attribuée à une personne (vétérinaire ou ASV).
- Durée saisie en **heures + minutes + secondes** (champs vides = 0) ou au chronomètre ; enregistrée à la seconde ;
  date automatique, non demandée.
- Statistiques : case « Afficher les secondes ». Décochée, chaque statistique (calculée sur les secondes exactes)
  est affichée **arrondie à la minute supérieure** (jamais inférieure). Choix mémorisé dans le navigateur.
- Chronomètres multiples (`localStorage.chronos`, propres à chaque navigateur) : chacun garde acte/espèce/personne,
  ses parties et pauses ; pastilles dans l'en-tête ; un chrono arrêté reste « à enregistrer » jusqu'à l'enregistrement.
- Personne par défaut (Réglages > Personnes) pré-remplie à chaque nouvelle durée : c'est l'utilisateur (Yanis ZOUABI).
- Choix de l'acte : champ de recherche qui filtre au fur et à mesure (mots dans le nom de l'acte ou de sa catégorie,
  accents et majuscules ignorés) ; la valeur reste dans un `<select name="actId">` caché.
- Espèces : liste fixe Chien, Chat, Lapin.
- Aucun nom de client ou d'animal stocké.
- Archiver plutôt que supprimer les actes et les personnes (l'historique reste intact).

## Tester
`python -m http.server 8000` puis http://localhost:8000.
