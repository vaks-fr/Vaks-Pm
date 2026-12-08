/**
 * Settings « secret » : stockés chiffrés at-rest sous une clé `…Enc`, alimentés
 * via une clé write-only en clair (`plainKey`), jamais ré-émis dans les lectures
 * admin (remplacés par un booléen `…Set`). Même philosophie que
 * `IdentityProvider.oidcClientSecretEnc`.
 */
export const SECRET_SETTINGS: { plainKey: string; encKey: string; setKey: string }[] = [
  {
    plainKey: 'teams.provisioning.clientSecret',
    encKey: 'teams.provisioning.clientSecretEnc',
    setKey: 'teams.provisioning.clientSecretSet',
  },
  {
    // Secret de l'app « lecteur » SharePoint (mode d'identité `selected_granter`).
    // App minimale scopée `Sites.Selected` par laquelle transitent les lectures
    // agents ; le grant `read` lui est posé par l'app de provisioning (FullControl).
    plainKey: 'teams.provisioning.reader.clientSecret',
    encKey: 'teams.provisioning.reader.clientSecretEnc',
    setKey: 'teams.provisioning.reader.clientSecretSet',
  },
  {
    // Clé privée PKCS#8 (PEM) de l'app de provisioning en mode **certificat**
    // (private_key_jwt). Alternative secretless au client secret : renseignée
    // avec `teams.provisioning.certThumbprint`, elle prend le pas sur le secret.
    plainKey: 'teams.provisioning.privateKey',
    encKey: 'teams.provisioning.privateKeyEnc',
    setKey: 'teams.provisioning.privateKeySet',
  },
  {
    // Clé privée PKCS#8 (PEM) de l'app « lecteur » SharePoint en mode certificat.
    plainKey: 'teams.provisioning.reader.privateKey',
    encKey: 'teams.provisioning.reader.privateKeyEnc',
    setKey: 'teams.provisioning.reader.privateKeySet',
  },
  {
    // Mot de passe du relais SMTP, saisi depuis l'admin (write-only, chiffré
    // at-rest, jamais ré-affiché). Résolu par tenant à l'enqueue et transmis au
    // worker dans le job email. Fallback : secret Swarm `SMTP_PASSWORD`.
    plainKey: 'smtp.password',
    encKey: 'smtp.passwordEnc',
    setKey: 'smtp.passwordSet',
  },
  {
    // Bot token Slack (`xoxb-…`) du provisioning d'espaces de collaboration :
    // crée un canal à l'activation du projet et invite les membres. Write-only,
    // chiffré at-rest, résolu par tenant côté service.
    plainKey: 'slack.provisioning.botToken',
    encKey: 'slack.provisioning.botTokenEnc',
    setKey: 'slack.provisioning.botTokenSet',
  },
  {
    // Clé privée PKCS#8 (PEM) du compte de service Google Chat (provisioning
    // d'espaces de collaboration, 3ᵉ fournisseur) — signe l'assertion
    // JWT-bearer échangée contre un jeton d'accès (délégation domain-wide,
    // impersonation `gchat.provisioning.subjectEmail`). Write-only, chiffrée
    // at-rest, résolue par tenant côté service.
    plainKey: 'gchat.provisioning.privateKey',
    encKey: 'gchat.provisioning.privateKeyEnc',
    setKey: 'gchat.provisioning.privateKeySet',
  },
  {
    // Clé privée RS256 (PKCS#8 PEM) que NOUS détenons en mode Workload Identity
    // Federation (Google Chat sans clé de compte de service). Signe le JWT OIDC
    // self-issued présenté à STS ; Google n'en connaît que le JWKS public collé
    // dans la config du pool. Générée par l'app (bouton admin), jamais saisie à
    // la main, chiffrée at-rest, jamais ré-affichée. Le JWKS public, lui, n'est
    // pas secret et est exposé en clair (`gchat.provisioning.wifJwksPublic`).
    plainKey: 'gchat.provisioning.wifSigningKey',
    encKey: 'gchat.provisioning.wifSigningKeyEnc',
    setKey: 'gchat.provisioning.wifSigningKeySet',
  },
  {
    // Clé privée PKCS#8 (PEM) du compte de service Google Drive (provisioning
    // d'un Drive partagé par projet, 4ᵉ fournisseur). Namespace distinct de
    // Google Chat : un client peut provisionner des Drives sans activer Chat.
    // Write-only, chiffrée at-rest, résolue par tenant côté service.
    plainKey: 'gdrive.provisioning.privateKey',
    encKey: 'gdrive.provisioning.privateKeyEnc',
    setKey: 'gdrive.provisioning.privateKeySet',
  },
  {
    // Clé privée RS256 que NOUS détenons en mode Workload Identity Federation
    // pour le provisioning Drive (générée par le bouton admin, jamais saisie).
    // Le JWKS public correspondant (`gdrive.provisioning.wifJwksPublic`) n'est
    // pas secret et reste exposé en clair.
    plainKey: 'gdrive.provisioning.wifSigningKey',
    encKey: 'gdrive.provisioning.wifSigningKeyEnc',
    setKey: 'gdrive.provisioning.wifSigningKeySet',
  },
];

/**
 * Secrets stockés EN CLAIR (historique, non chiffrés at-rest) mais write-only :
 * jamais renvoyés au panneau admin, remplacés par un booléen d'existence. Le
 * service qui en a besoin les relit via `SettingsReaderService.getAll`.
 * `setKey` reprend le nom déjà exposé par l'écran Agents (`agents-admin.controller`).
 * TODO : les chiffrer at-rest (passer dans SECRET_SETTINGS) demande d'adapter
 * `agent-runs.service` qui compare la valeur en clair.
 */
export const WRITE_ONLY_PLAINTEXT_SETTINGS: { key: string; setKey: string }[] = [
  { key: 'agents.gateway.sharedSecret', setKey: 'agents.gateway.secretSet' },
];
