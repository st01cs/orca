import {
  cloudConversation,
  type ConnectorTurnFor
} from '../../shared/connectors/connector-cloud-contract'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'

export function replyToCloudThread(
  runtime: Pick<OrcaRuntimeService, 'getConnectorCloud'>,
  conversation: ConversationKey,
  replyId: string,
  text: string,
  turnFor: ConnectorTurnFor
) {
  const cloud = cloudConversation(conversation)
  return cloud
    ? (runtime
        .getConnectorCloud()
        ?.reply({ replyId, conversation: cloud, turnId: Date.now(), text, turnFor }) ?? null)
    : null
}
