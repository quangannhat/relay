import { RpcClient, RpcSerialization, RpcServer } from "@effect/rpc"
import { NodeSocket } from "@effect/platform-node"
import { Cause, Context, Effect, HashSet, Layer, Schedule, Stream } from "effect"
import type { FromGroup } from "@effect/rpc/RpcClient"
import { RpcClientError } from "@effect/rpc/RpcClientError"
import { RelayRpc } from "./rpc.js"

export type RelayRpcClientService = FromGroup<typeof RelayRpc, RpcClientError>

export class RelayRpcClient extends Context.Tag("relay/RpcClient")<
  RelayRpcClient,
  RelayRpcClientService
>() {}

export const RelayRpcClientLive = (
  socketPath: string,
  { retryTransientErrors = true }: { retryTransientErrors?: boolean } = {}
) =>
  Layer.scoped(RelayRpcClient, RpcClient.make(RelayRpc)).pipe(
    Layer.provide(RpcClient.layerProtocolSocket({ retryTransientErrors })),
    Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(NodeSocket.layerNet({ path: socketPath }))
  )

// The socket reconnects below the RPC layer. A terminated stream needs a new
// subscription with the last event ID delivered to its consumer.
export const subscribeTaskEvents = (relay: RelayRpcClientService, afterId = 0) =>
  Stream.suspend(() => {
    let cursor = afterId
    return Stream.suspend(() => relay.SubscribeEvents({ afterId: cursor })).pipe(
      Stream.tap(event => Effect.sync(() => { cursor = event.id })),
      Stream.catchAllCause(cause =>
        Cause.isInterruptedOnly(cause) &&
        HashSet.has(Cause.interruptors(cause), RpcServer.fiberIdTransientInterrupt)
          ? Stream.fail(new RpcClientError({ reason: "Protocol", message: "Daemon interrupted the subscription" }))
          : Stream.failCause(cause)
      ),
      Stream.retry(Schedule.spaced("1 second"))
    )
  })
