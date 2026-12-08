# Politique de sécurité / Security policy

## Signaler une vulnérabilité / Reporting a vulnerability

**FR** — Si vous pensez avoir trouvé une faille de sécurité dans Vaks-PM, merci de **ne pas ouvrir
d'issue publique**. Écrivez-nous en privé :

- **E-mail** : security@vaks.fr (objet : `[SECURITY] …`)
- Ou via le signalement privé de vulnérabilité de GitHub (onglet *Security* → *Report a vulnerability*) lorsqu'il est activé sur ce dépôt.

Merci d'indiquer : la version concernée (tag d'image `sha-…` ou date de version), les étapes de
reproduction, l'impact estimé et, si possible, une preuve de concept minimale. Ne communiquez pas de
données réelles de clients.

**EN** — If you believe you have found a security vulnerability in Vaks-PM, please **do not open a public
issue**. Contact us privately at the address above (subject: `[SECURITY] …`) or through GitHub private
vulnerability reporting when enabled. Please include the affected version, reproduction steps, the
estimated impact and, if possible, a minimal proof of concept. Do not include real customer data.

## Ce que vous pouvez attendre / What to expect

| Étape / Step | Objectif / Target |
|---|---|
| Accusé de réception / Acknowledgement | sous 5 jours ouvrés / within 5 business days |
| Première évaluation / Initial assessment | sous 10 jours ouvrés / within 10 business days |
| Correctif ou plan de remédiation / Fix or remediation plan | communiqué selon la gravité / shared depending on severity |

Nous coordonnons la divulgation avec vous : merci de nous laisser un délai raisonnable pour corriger
avant toute publication. Les chercheurs qui le souhaitent sont crédités dans le CHANGELOG.

## Périmètre / Scope

Dans le périmètre : le code de ce dépôt (API, web, worker, MCP, images publiées) et le site `vaks-pm.com`.

Hors périmètre : l'infrastructure hébergée par les clients (Vaks-PM s'installe on-premise, la sécurité
de l'hôte, du réseau et des sauvegardes relève de l'exploitant — voir le modèle de responsabilité
partagée), le déni de service volumétrique, l'ingénierie sociale, et les rapports issus uniquement de
scanners automatiques sans impact démontré.

## Versions prises en charge / Supported versions

Seule la dernière version publiée reçoit des correctifs de sécurité. Mettez à jour vers la dernière
image avant de signaler.
