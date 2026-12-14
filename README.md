# AgentFrontEditor

AgentFrontEditor ouvre l’interface d’un projet local et permet de demander des modifications à un agent en désignant l’élément concerné dans l’aperçu.

## Démarrer

AgentFrontEditor requiert Node.js 22 ou une version ultérieure. Pour appliquer des modifications, choisissez un fournisseur dans **Paramètres**.

```sh
npm start
```

Ouvrez [AgentFrontEditor](http://127.0.0.1:4173). Au premier démarrage, vous pouvez essayer la démo **Atelier**. Aux démarrages suivants, l’éditeur rouvre le dernier projet de la liste **Projets récents** du même navigateur, à la même adresse. Une simple actualisation de la page conserve le projet déjà ouvert, y compris si vous avez choisi la démo.

AgentFrontEditor écoute en local et ne nécessite aucune installation de dépendances npm.

## Modifier un projet

1. Cliquez sur **Ouvrir un projet → Projet web**, choisissez le dossier source avec **Parcourir…**, puis renseignez l’URL locale, par exemple `http://localhost:5173`. Indiquez une commande de lancement ou démarrez le serveur vous-même.
2. Cliquez sur un bouton, un champ ou tout autre élément de l’aperçu en mode **Inspecter** (`V`), ou tracez une zone en mode **Sélectionner une zone** (`R`). Le mode **Interagir** (`H`) permet d’utiliser les contrôles de la page, par exemple pour ouvrir une boîte de dialogue avant de sélectionner un de ses champs.
3. Vérifiez le fichier affiché dans **Sélection**. Cliquez sur son chemin pour corriger l’association ou choisir un fichier manuellement.
4. Décrivez le changement et envoyez-le à l’agent. AgentFrontEditor affiche sa réponse et les fichiers modifiés, puis recharge l’aperçu. Vérifiez les changements avec les outils habituels du projet, par exemple `git diff` dans un dépôt Git.

### Gagner du temps

- Dans **Structure**, filtrez par nom, balise, sélecteur ou identifiant Windows. La recherche ignore les accents. **Entrée** choisit le premier résultat ; **Échap** retire le filtre. L’inspection directe reste disponible sur petit écran.
- Le texte en cours est conservé dans la session de cet onglet pour le projet et sa cible. Après un rechargement, vérifiez la sélection avant d’envoyer : la cible d’édition n’est pas mémorisée avec le texte. Vider la zone efface ce brouillon. Si le navigateur refuse le stockage, la saisie reste disponible lors des changements de projet, mais pas après rechargement de la page.
- **Historique → Réutiliser** et les suggestions ajoutent du texte au brouillon sans écraser la saisie existante. Aucune de ces actions n’envoie la demande.
- Depuis **Akasha** ou **Akasha OS Preview**, [préparez un brouillon FrontEditor](integrations/README.md). Ouvrez le lien local, vérifiez le texte, choisissez le projet et la cible puis cliquez sur **Insérer sans envoyer**. L’envoi à l’agent reste une action distincte.

## Créer un brouillon OpenGuildKit (optionnel)

Avec un projet web local déjà initialisé dans OpenGuildKit, indiquez le chemin absolu d’un CLI OpenGuildKit de confiance, installé hors du projet, avant de démarrer FrontEditor. Utilisez une version dont `openguildkit task new --help` propose `--criterion`, `--scope` et `--id`. Cette option ne recherche pas de CLI dans le projet et n’installe aucune dépendance.

Sous Windows (PowerShell) :

```powershell
$env:FRONTEDITOR_OPENGUILDKIT_EXECUTABLE = (Get-Command openguildkit.exe -ErrorAction Stop).Source
npm start
```

Sous Linux ou macOS :

```sh
FRONTEDITOR_OPENGUILDKIT_EXECUTABLE="$(command -v openguildkit)" npm start
```

Sélectionnez un élément ou une zone de l’aperçu, vérifiez le fichier proposé, puis cliquez sur **Créer une tâche OpenGuildKit**. Saisissez l’objectif et un à dix critères d’acceptation, un par ligne. Ajoutez le demandeur si le profil l’exige. Après confirmation, FrontEditor appelle uniquement `openguildkit task new` et affiche l’identifiant du brouillon. Si la réponse n’arrive pas, réessayez depuis le même dialogue sans changer les champs : le même brouillon est réutilisé. Avant de rouvrir le dialogue, vérifiez la liste des brouillons dans OpenGuildKit.

Le brouillon reçoit le sélecteur (ou l’indication de zone), le chemin relatif du fichier proposé lorsqu’il existe et vos critères. Si le sélecteur dépasse 180 caractères, le dialogue l’indique et le brouillon conserve le fichier proposé sans transmettre ce sélecteur. Il ne contient pas le HTML, le code associé ni l’adresse de l’aperçu. Le fichier est un périmètre **proposé**, pas approuvé ; les chemins contenant des caractères que le contrat ne sait pas traiter littéralement (p. ex. `app/[slug]/page.tsx`) restent une indication dans le motif du brouillon. Relisez le brouillon dans OpenGuildKit pour examiner son périmètre et poursuivre son flux d’approbation. Aucun agent n’est lancé, aucun fournisseur n’est appelé et aucun fichier source n’est modifié à cette étape.

L’intégration est réservée aux projets web locaux, pas à la démo Atelier ni aux captures Windows. Elle ne modifie ni les droits ni le mode de garde d’OpenGuildKit.

## Démarrer le projet automatiquement

Dans **Ouvrir un projet**, remplissez **Commande de lancement** et cliquez sur **Vérifier et ouvrir**. La commande est facultative. AgentFrontEditor vérifie le projet dès son ajout, à chaque réouverture depuis les projets récents et lors de la reprise au démarrage.

- **Web** — Pour un serveur Vite, vous pouvez saisir `npm run dev -- --port 5173` avec l’adresse `http://localhost:5173`. L’éditeur lance la commande uniquement si le port est libre. Si un autre service occupe ce port, vérifiez l’adresse de l’aperçu.
- **Windows** — Sélectionnez une fenêtre ouverte ou indiquez le processus à détecter. Pour `dotnet run`, utilisez le nom de l’exécutable de votre application, par exemple `Studio.exe`. Pour une commande directe comme `.\bin\Studio.exe`, ce nom est prérempli. Un processus du même nom, même réduit, empêche un second lancement. Si Windows ne peut pas identifier la fenêtre avec certitude, sélectionnez-la dans la liste.

L’éditeur attend environ 30 secondes que le port ou la fenêtre soit disponible. Si le démarrage prend plus longtemps, vérifiez l’application puis réessayez. Pour modifier ou désactiver la commande du projet actif, cliquez sur **Ouvrir un projet**, modifiez ou videz le champ, puis validez. Changer de projet ou fermer l’éditeur laisse les applications en cours d’exécution.

Utilisez uniquement des commandes et des dossiers de confiance. La commande s’exécute avec les droits de votre compte dans le dossier source, via `cmd.exe` sous Windows ou `/bin/sh` ailleurs. Elle est enregistrée en clair dans les paramètres locaux de l’éditeur. N’y placez pas de secrets. Sous Windows, choisissez un dossier associé à une lettre de lecteur.

## Retrouver un projet

Cliquez sur le nom du projet dans la barre du haut pour afficher les **Projets récents**. Vous pouvez aussi y accéder depuis **Ouvrir un projet**. Recherchez un nom ou un chemin, puis cliquez sur le résultat ou appuyez sur Entrée pour ouvrir le premier de la liste.

- Pour un projet web, l’éditeur réutilise la dernière adresse saisie pour ce dossier. Sans commande de lancement, démarrez le serveur de développement puis actualisez l’aperçu.
- Pour une application Windows, l’éditeur reprend automatiquement la capture au démarrage s’il retrouve la même fenêtre du même processus. Sinon, le formulaire reprend le dossier source. Vérifiez la fenêtre proposée ou choisissez-en une, puis cliquez sur **Ouvrir le projet**.
- Si le dossier a été déplacé, utilisez **Parcourir…** dans le formulaire prérempli pour le retrouver.

Le navigateur conserve les 20 derniers projets pour cette adresse d’AgentFrontEditor. Il enregistre le dossier et l’URL complète saisie ou, pour Windows, le nom du processus et une empreinte de la fenêtre. La croix d’une ligne retire le raccourci de la liste et de la reprise automatique. Les fichiers restent sur le disque.

## Inspecter une application Windows

1. Cliquez sur **Ouvrir un projet → Application Windows**. Choisissez le dossier source avec **Parcourir…**.
2. Sélectionnez la fenêtre à inspecter ou indiquez une commande de lancement et le processus attendu. Gardez la fenêtre visible dans la même session de bureau Windows qu’AgentFrontEditor.
3. Sélectionnez un contrôle dans la capture ou dans **Structure**. Vous pouvez aussi tracer une zone. Vérifiez le fichier source proposé ou associez-le manuellement.
4. Envoyez votre demande à l’agent. Recompilez ou relancez l’application si nécessaire, puis utilisez **Actualiser** pour reprendre une capture. Si la relance crée une nouvelle fenêtre, sélectionnez-la de nouveau dans **Ouvrir un projet**.

La capture est un aperçu statique. Utilisez la fenêtre Windows pour modifier son état avant de reprendre une capture. L’inspection dépend de ce que l’application expose à Windows UI Automation. Les contrôles personnalisés peuvent être sélectionnés par zone. Pour faciliter le lien avec le code, attribuez un identifiant stable au contrôle, par exemple `AutomationProperties.AutomationId` en WPF ou la propriété `Name` côté WinForms. [Propriété AutomationId](https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/use-the-automationid-property)

## Fournisseurs

Ouvrez **Paramètres → Fournisseurs**, sélectionnez le moteur, renseignez ses champs et enregistrez. **Tester la connexion** vérifie la présence d’un CLI ou interroge la liste des modèles d’une API compatible.

- **Codex** utilise Codex CLI et son compte connecté avec `codex login`. Le modèle est facultatif. En cas de rejet du modèle par le catalogue du compte avant toute action, AgentFrontEditor essaie une fois avec `gpt-5.6-luna`.
- **Claude Code** utilise le CLI installé en local et son compte connecté avec `claude auth login`. Utilisez une version récente du CLI. Le modèle est facultatif. [Référence Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
- **API compatible OpenAI** accepte une URL de base telle que `https://api.openai.com/v1`, un identifiant de modèle et une clé API. La clé est facultative pour une passerelle personnalisée qui accepte les requêtes sans authentification. [Appels d’outils OpenAI](https://developers.openai.com/api/docs/guides/function-calling)
- **Modèle local** accepte un serveur local tel qu’Ollama (`http://127.0.0.1:11434/v1`) ou LM Studio (`http://127.0.0.1:1234/v1`). Choisissez un modèle installé qui accepte les appels d’outils. [Compatibilité Ollama](https://docs.ollama.com/api/openai-compatibility), [Compatibilité LM Studio](https://lmstudio.ai/docs/developer/openai-compat/tools)

Les fournisseurs HTTP utilisent Chat Completions avec des appels d’outils pour rechercher, lire et modifier les fichiers source existants du projet. Le fournisseur reçoit les extraits de code consultés pendant la demande.

## Skills de design

Dans **Paramètres → Skills de design**, cliquez sur **Ajouter un skill**. Sélectionnez un fichier `SKILL.md` ou collez des consignes Markdown autonomes. AgentFrontEditor reprend le nom et la description de l’en-tête du fichier, s’ils sont disponibles. Vous pouvez activer, désactiver ou supprimer chaque skill. Les consignes actives sont ajoutées au contexte de chaque demande, quel que soit le fournisseur.

Les paramètres sont communs aux projets ouverts dans cette installation. Les clés des fournisseurs HTTP sont enregistrées côté serveur dans le fichier de configuration local, en clair et avec les permissions du compte. L’interface indique qu’une clé est présente et permet de la remplacer ou de l’effacer.

## Compatibilité

- L’aperçu accepte les serveurs HTTP ou HTTPS en boucle locale. Il passe par un proxy qui injecte la sélection visuelle et relaie les assets et les WebSockets de développement. Les sites qui ont besoin de leurs cookies de session ou d’en-têtes d’authentification peuvent demander un mode d’aperçu adapté.
- La recherche de source utilise des indices du DOM. Pour annoter un élément dont le fichier est difficile à retrouver, vous pouvez définir `data-fe-source="src/App.tsx"` et, si elle est stable, `data-fe-line="42"` sur l’élément dans votre projet.
- Le dossier de paramètres par défaut est `%LOCALAPPDATA%/FrontEditor` sous Windows et `$XDG_CONFIG_HOME/fronteditor` ou `~/.config/fronteditor` ailleurs. Vous pouvez le choisir avec `FRONTEDITOR_SETTINGS_DIR`.
- Définissez `PORT` pour changer le port de l’éditeur. Pour un CLI installé hors du `PATH`, indiquez le chemin de son exécutable avec `FRONTEDITOR_CODEX_PATH` ou `FRONTEDITOR_CLAUDE_PATH`. Les variables `FRONTEDITOR_CODEX_MODEL` et `FRONTEDITOR_CLAUDE_MODEL` définissent le modèle CLI si le champ correspondant est vide.
