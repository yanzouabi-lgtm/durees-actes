# Durées d'actes vétérinaires

Site pour enregistrer la durée des actes (consultations, chirurgies, préparations pré-opératoires)
et en calculer les statistiques : médiane, moyenne, écart-type, quartiles, objectifs, graphiques.

- **Hébergement** : GitHub Pages (gratuit).
- **Données et connexion** : Firebase (Firestore + connexion Google).
- **Aucune installation requise** : ce sont de simples fichiers HTML, CSS et JavaScript.

---

## 1. Configurer Firebase (une seule fois)

### 1.1 Créer la base de données
1. Ouvrir <https://console.firebase.google.com> et choisir votre projet.
2. Menu de gauche : **Créer > Firestore Database**, puis **Créer une base de données**.
3. Emplacement : **eur3 (Europe)** ou `europe-west1`. Mode : **production**.

### 1.2 Coller les règles de sécurité
1. Firestore Database > onglet **Règles**.
2. Remplacer tout le contenu par celui du fichier [firestore.rules](firestore.rules).
3. Cliquer **Publier**.

Ces règles font que chaque compte Google ne voit et ne modifie que ses propres données.

### 1.3 Activer la connexion Google
1. Menu de gauche : **Créer > Authentication**, puis **Commencer**.
2. Onglet **Mode de connexion** > **Google** > **Activer**.
3. Choisir votre adresse e-mail comme « adresse e-mail d'assistance », puis **Enregistrer**.

### 1.4 Déclarer l'application web et récupérer sa configuration
1. Roue dentée en haut à gauche > **Paramètres du projet** > onglet **Général**.
2. En bas, « Vos applications » : cliquer l'icône **`</>`** (Web).
3. Surnom : `durees-actes`. Ne pas cocher Firebase Hosting. Cliquer **Enregistrer l'application**.
4. Firebase affiche un bloc `const firebaseConfig = { apiKey: "...", ... }`.
5. Copier ces valeurs dans le fichier [js/firebase-config.js](js/firebase-config.js), à la place des `A_REMPLACER`.

> Ces valeurs ne sont pas secrètes : elles peuvent être publiées sur GitHub.
> La protection des données vient des règles de l'étape 1.2.

---

## 2. Tester sur l'ordinateur

Dans un terminal ouvert dans ce dossier :

```
python -m http.server 8000
```

Puis ouvrir <http://localhost:8000> dans le navigateur et se connecter avec Google.
À la première connexion, les 3 catégories et les 6 actes de départ sont créés automatiquement.
Pensez à ajouter les vétérinaires et ASV dans **Réglages > Personnes**.

(Arrêter le serveur : `Ctrl + C` dans le terminal.)

---

## 3. Mettre en ligne sur GitHub Pages

1. Sur <https://github.com/new>, créer un dépôt (par ex. `durees-actes`). Il peut être **public** :
   aucune donnée n'est dans le code, tout est dans Firestore.
   *(GitHub Pages sur un dépôt privé nécessite un abonnement payant.)*
2. Envoyer les fichiers (dans un terminal ouvert dans ce dossier) :
   ```
   git add .
   git commit -m "Première version"
   git remote add origin https://github.com/VOTRE-PSEUDO/durees-actes.git
   git push -u origin main
   ```
3. Sur GitHub, dans le dépôt : **Settings > Pages**. Sous « Build and deployment » :
   Source **Deploy from a branch**, branche **main**, dossier **/ (root)**, puis **Save**.
4. Après 1 à 2 minutes, le site est disponible à l'adresse
   `https://VOTRE-PSEUDO.github.io/durees-actes/`.
5. **Important :** dans Firebase, **Authentication > Paramètres > Domaines autorisés** >
   **Ajouter un domaine** : `VOTRE-PSEUDO.github.io`. Sans cela, la connexion Google est refusée.

### Mettre à jour le site plus tard
```
git add .
git commit -m "Description du changement"
git push
```

---

## Utilisation

- **Bouton +** (en bas à droite, sur toutes les pages) : nouvelle durée.
  - **Acte** : tapez quelques lettres (ex. « ovar », « chir cha ») et la liste se filtre au fur et à mesure,
    sans tenir compte des accents ni des majuscules ; le nom de la catégorie compte aussi.
    Flèches ↑ ↓ puis Entrée, ou clic, pour choisir. La flèche ▾ affiche tous les actes.
  - Saisie en heures, minutes et secondes (un champ vide compte pour 0).
  - Ou bien le **chronomètre** : Démarrer, puis Arrêter remplit la durée à la seconde près.
  - **Pause** (ex. attente d'un résultat de prise de sang) : bouton Pause, puis Reprendre.
    Chaque partie et chaque pause sont enregistrées ; la durée retenue pour les statistiques est le temps effectif,
    sans les pauses. Le détail et le total avec pauses apparaissent dans l'historique et l'export CSV.
    Sans chronomètre, « + Ajouter un temps de pause » permet de saisir la pause à la main.
  - **Plusieurs actes en même temps** : on peut fermer la fenêtre (bouton Fermer) pendant qu'un chronomètre tourne ou est en pause,
    et cliquer sur + pour chronométrer un autre acte. Chaque chronomètre en cours apparaît en haut de la page
    (acte, temps, état) ; un clic dessus rouvre sa fenêtre pour reprendre, arrêter et enregistrer.
    Pour abandonner un chronomètre sans l'enregistrer : la croix × de sa pastille, ou « Supprimer ce chrono »
    dans sa fenêtre (une confirmation est demandée).
  - Les chronomètres continuent même si la fenêtre est fermée ou la page rechargée
    (une pastille ⏱ s'affiche alors en haut de la page).
  - La date est enregistrée automatiquement. La personne cochée « Par défaut » dans Réglages
    et la dernière espèce utilisée sont pré-remplies.
- **Historique** : filtres, modification (✎), suppression (🗑), export CSV pour Excel.
- **Statistiques** : un tableau par acte ; cliquer sur un acte pour voir l'histogramme et l'évolution.
  La section **Comparer** met deux actes ou deux personnes côte à côte.
  La case **Afficher les secondes** choisit entre les durées exactes et un arrondi à la minute supérieure.
- **Réglages** : actes (catégorie, objectif de durée), personnes, catégories.
  Archiver retire un élément de la saisie sans effacer son historique.
- **Hors ligne** : les saisies sont gardées sur l'appareil et synchronisées au retour du réseau.
- **Installation sur téléphone** : iPhone : Partager > « Sur l'écran d'accueil ».
  Android : menu ⋮ > « Installer l'application ».

### Méthodes de calcul
- **Écart-type** : écart-type d'échantillon (n − 1), comme `ECARTYPE` dans Excel.
- **Quartiles et médiane** : interpolation linéaire, comme `QUARTILE.INCLURE` dans Excel.
- **Écart moyen** : moyenne moins objectif (positif = plus long que l'objectif).
- **Dans l'objectif** : part des durées inférieures ou égales à l'objectif.
