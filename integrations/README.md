# Préparer une modification depuis Akasha

Ce plugin prépare un **brouillon** avec une URL locale. Il n’ouvre pas d’application, ne choisit pas de projet, ne change pas de fournisseur et ne modifie aucun fichier. Les deux hôtes utilisent le même binaire WebAssembly, sans import, avec deux manifestes et deux interfaces binaires différents.

## Préparer FrontEditor

1. Dans le dossier de cette version d’AgentFrontEditor, lancez `npm start` avec Node.js 22 ou plus récent. Les deux paquets précompilés sont fournis, Rust n’est pas nécessaire pour les utiliser.
2. Vérifiez que **votre instance** écoute sur `http://127.0.0.1:4173` dans le navigateur qui ouvrira le lien. Si ce port est occupé, ne transmettez pas le lien à un autre service. Si vous avez choisi un autre port local, reportez uniquement la partie commençant par `#fronteditor=` après l’adresse de votre instance.
3. Choisissez ci-dessous le paquet de votre hôte. Si un module du même nom est déjà installé, vérifiez-le avant remplacement. Les paquets sont locaux, non publiés et non signés. Respectez la politique d’installation de l’hôte ; n’abaissez pas les contrôles si elle exige une signature.

## Akasha : plugin Tool

Depuis la racine d’AgentFrontEditor, sur la même installation que le démon :

```sh
akasha plugin install ./integrations/akasha/fronteditor
akasha plugin list
```

Si le démon était arrêté, lancez-le et utilisez `akasha plugin reload`. Vérifiez que `fronteditor` apparaît. Le manifeste ne sollicite aucune permission. Dans Akasha, demandez par exemple « Prépare un brouillon FrontEditor pour agrandir ce bouton ». Le contrat d’outil est `TOOL: plugin.call fronteditor Agrandis ce bouton`. Vérifiez le lien restitué, notamment que son hôte est votre boucle locale. Le plugin ne contrôle ni la reformulation ni l’affichage du modèle d’Akasha.

## Akasha OS Preview : module déclaratif

Conservez tout le répertoire `fronteditor.aospkg` (manifeste, interface et binaire). Il s’agit d’un paquet local, distinct du catalogue signé. Il ne demande aucune capacité. Si votre politique impose le catalogue signé, arrêtez-vous ici : ce paquet ne peut pas être installé dans cette configuration.

**Windows Preview 0.19.0** fournit `aos-ui-egui.exe`, pas le shell texte `aos-ui`. Utilisez un client de session autorisé à appeler `module.install`, avec `source_dir` égal au chemin absolu du répertoire décompressé. Le client doit conserver son identité et ses droits réels. Vérifiez dans `module.list` que `fronteditor` est actif (hors quarantaine), sans capacité accordée, puis ouvrez son panneau avec `module.ui`. Ne collez pas les commandes ci-dessous dans PowerShell ni dans le chat graphique.

**Si votre distribution inclut le shell texte `aos-ui`**, utilisez-le dans la session Preview. Adaptez ce chemin absolu sans espace à votre installation :

```text
/install D:\dev\AgentFrontEditor\integrations\akasha-os\fronteditor.aospkg
/modules
```

Vérifiez que `fronteditor.prepare` est listé, ouvrez le panneau FrontEditor dans l’interface Preview, saisissez la demande puis choisissez **Préparer le lien**. Copiez le dernier résultat `url`. Un client de `module.invoke` utilise les champs `{"module":"fronteditor","tool":"fronteditor.prepare","args":{"request":"Agrandis ce bouton"}}` avec son propre contexte d’identité et d’autorisation. Un agent doit obtenir `tool.invoke:fronteditor` via l’hôte. L’appel initial de lecture avec `{}` renvoie une table vide ; aucun lien n’est créé sans demande.

Cette intégration cible le chargeur WASM de **Preview**, pas une VM seL4 dépourvue de ce chargeur et du navigateur.

## Importer dans l’éditeur

Ouvrez le lien dans le navigateur de votre poste. Une ouverture externe ne relance pas le dernier projet enregistré. Vérifiez le texte dans **Brouillon externe à vérifier**. Ouvrez le bon projet, sélectionnez l’élément ou la zone à corriger et vérifiez le fichier associé. **Insérer sans envoyer** ajoute le texte à la saisie ; **Ignorer** le retire. L’agent ne reçoit de demande qu’après un envoi séparé. La configuration et les permissions ordinaires de FrontEditor s’appliquent alors.

Le texte transmis occupe au plus **320 octets UTF-8**, sur une ligne. Le fragment `#fronteditor=v1.…` est encodé en base64url, non chiffré. Il n’est pas envoyé au serveur HTTP et est retiré de la barre d’adresse. Il peut rester dans les journaux de l’hôte, la conversation, le presse-papiers ou l’historique du navigateur : **n’y mettez pas de secret**. Ne faites pas confiance à une demande simplement parce qu’elle est présentée comme un brouillon. Aucun paramètre de projet, d’exécution ou d’approbation n’est accepté.

## Reconstruire et vérifier

Depuis la racine du dépôt :

```sh
rustup target add wasm32-unknown-unknown
node integrations/build.mjs
node --test
```

Le script utilise Cargo et le verrou de dépendances, génère les deux fichiers WASM et calcule le SHA-256 du manifeste Preview. Le test Node fonctionne sans recompilation. Voir les [mentions des dépendances](NOTICES.txt).

Vérifications facultatives sur des copies de confiance, hors des données utilisateur :

- `python checks/hosts.py ../akasha ../akasha-os` : nécessite Rust/Cargo natif et les deux dépôts. Compile les chargeurs Rust réels dans un banc temporaire avec services refusés, installe et rouvre le module Preview, contrôle son document déclaratif, le rejet d’un binaire altéré et le refus d’un appel sans capacité. L’option `--packages` désigne au besoin le dossier extrait qui contient `akasha/` et `akasha-os/`. Ce n’est pas un démarrage complet des applications.
- `python checks/browser.py` : nécessite Python, Playwright et Chromium (variable `CHROMIUM` pour un binaire local). Lance un éditeur isolé sur un port libre, vérifie la destination du lien fourni et son transfert, les refus et les brouillons. Les réponses d’agent sont simulées uniquement pour tester l’historique. `--baseline CHEMIN` compare à une copie antérieure du dépôt, sur la même démo. Le compteur mesure les ajouts directs à l’arborescence pour 50 sélections, pas les temps réseau ou IA.
