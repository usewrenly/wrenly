/**
 * Inference means asking an AI model for an answer: an explanation, plan or code.
 * Exports the shared connection rules and saved instruction types used by the API
 * and framework MCP servers. Importing this module sends no model request.
 */
export {
  resolveProviderDestination,
  isAllowedProviderAddress,
  ProviderDestinationError,
  type ProviderLookup,
} from "./network/destination";
export {
  createInferenceFetch,
  InferenceTransportError,
} from "./network/transport";
export {
  LOCAL_CLI_TOOLS,
  LOCAL_CLI_LABELS,
  LOCAL_CLI_DEFAULT_MODELS,
  LOCAL_CLI_REASONING_EFFORTS,
  LOCAL_CLI_SERVICE_TIERS,
  LOCAL_CLI_ENV_ALLOWLIST,
  isLocalCliTool,
  localCliEndpoint,
  parseLocalCliTool,
  pickLocalCliHostEnv,
  resolveLocalCliBinary,
  discoverLocalCliModels,
  discoverLocalCliModelDetails,
  parseAgyModelsOutput,
  parseAgyStreamJsonOutput,
  probeLocalCli,
  createCliInferenceFetch,
  type LocalCliTool,
  type LocalCliModelInfo,
  type LocalCliReasoningEffort,
  type LocalCliServiceTier,
} from "./cli/local-cli";
export {
  parseSkillGuidance,
  skillGuidanceMessage,
  SKILL_AUTHORITY,
  SKILL_GUIDANCE_SCHEMA,
  type FrozenSkill,
  type SkillGuidance,
} from "./guidance/skill-guidance";

export {
  parseEditInput,
  parseEditOutput,
  parseEditCompletion,
  EditContractError,
  type EditInput,
  type EditOutput,
  type FileOperation,
  type EditErrorCode,
} from "./contracts/edit-contract";

export {
  PROVIDER_ERROR_CODES,
  GENERATION_ERROR_CODES,
  GENERATION_ERROR_MESSAGES,
  NON_RETRYABLE_GENERATION_ERROR_CODES,
  GenerationContractError,
  classifyProviderHttpStatus,
  classifyGenerationFailure,
  type ProviderErrorCode,
  type GenerationErrorCode,
} from "./contracts/generation-errors";

export {
  ATTACHMENT_LIMITS,
  AttachmentPolicyError,
  validateAttachmentBatch,
  decodeAttachmentText,
  detectAttachmentImage,
  type AttachmentMediaType,
} from "./attachments/policy";
export {
  parseAttachmentSnapshot,
  type AttachmentSnapshot,
  type AttachmentReference,
} from "./attachments/references";
export {
  buildAttachmentMessage,
  type ModelAttachment,
  type AttachmentMessagePart,
} from "./attachments/model-content";
export {
  parseAttachmentWireContent,
  encodeAttachmentWireContent,
  ATTACHMENT_WIRE_SCHEMA,
  MAX_ATTACHMENT_TOOL_REQUEST_BYTES,
  type AttachmentWireContent,
} from "./attachments/wire-content";
export { attachmentPromptContent } from "./attachments/wire-content";
