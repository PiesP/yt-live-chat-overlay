# Product composition and consumer contracts

Use narrow capabilities where a caller crosses an ownership boundary. Keep
construction, cancellation and disposal with the owner. A private helper can
stay concrete. See the [portfolio policy](https://github.com/PiesP/.github/blob/master/MAINTENANCE_POLICY.md#composition-and-behavioral-contracts).

- [Chat source capabilities](../src/chat/source-contracts.ts) and [request lifetime evidence](chat-request-lifetime.md)
- [Renderer capabilities](../src/renderer/renderer-contracts.ts)
- [Response size failures](../src/chat/youtube/response-text.ts)
