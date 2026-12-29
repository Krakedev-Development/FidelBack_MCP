export type ProductLineKey =
  | 'custom_software'
  | 'krakedev_academy'
  | 'aws_certifications'
  | 'ai_assistants_b2b'
  | 'diplomado_ia_docencia';

export interface StructuredExtractionItem {
  key: string;
  value: string;
  status: 'captured' | 'partial' | 'missing';
}

export interface RequestedMcpToolCall {
  toolName:
    | 'cotizar_descuento_grupo'
    | 'agendar_cita'
    | 'registrar_lead_crm'
    | 'transferir_a_humano';
  arguments: Record<string, unknown>;
}

export interface AdContextInput {
  sourceId?: string;
  headline?: string;
  body?: string;
  welcomeText?: string;
  imageUrl?: string;
  campaignName?: string;
}

export interface LlmTurnInput {
  provider: 'gemini' | 'openai';
  model: string;
  apiKey?: string;
  systemPrompt: string;
  activeProductKey: ProductLineKey | null;
  requiredFields: string[];
  incrementalSummary: string;
  adSummary?: string;
  broadcastContext?: string;
  vectorStoreId?: string | null;
  useRagFirst?: boolean;
  isFirstInteraction?: boolean;
  hoursSinceLastMessage?: number | null;
  isPureGreetingWithoutContext?: boolean;
  pendingQuestionAnswered?: string | null;
  previousIntentLevel?: 'ALTO' | 'MEDIO' | 'BAJO' | null;
  recentHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  userMessage: string;
}

export interface LlmTurnOutput {
  replyText: string;
  detectedProductKey: ProductLineKey;
  intentLevel: 'ALTO' | 'MEDIO' | 'BAJO';
  intentJustification: string;
  extractedFields: StructuredExtractionItem[];
  nextAction: string;
  handoffCategory?: 'SUPPORT_OR_FRICTION' | 'SALES_REQUEST' | null;
  mcpToolCalls: RequestedMcpToolCall[];
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}
