# Several WABAs on one deployment (retired)

This page documented routing inbound webhooks from several Meta
WhatsApp Business Accounts (WABAs) under one or more Meta Apps using
`META_APP_SECRET` and `META_APP_ID`.

Those variables and the Meta webhook route have been removed with the
Cloud API provider. WhatsApp Web (Baileys) sessions are per account and
do not use Meta webhooks, app secrets or WABA subscriptions. See:

- [Cloud API removal and data migration](./whatsapp-web-baileys-cloud-api-removal.md)
- [WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md)
