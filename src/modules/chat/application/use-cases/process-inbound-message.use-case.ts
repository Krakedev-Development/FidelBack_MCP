import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../../../context/database/prisma.service";
import { CLEARMINDS_MCP_RESOURCES } from "../../../mcp/infrastructure/resources/clearminds-catalog.resource";
import { McpRegistryService } from "../../../mcp/application/services/mcp-registry.service";
import {
  McpResourceDefinition,
  McpToolExecutionResult,
} from "../../../mcp/domain/interfaces/mcp-tool.port";
import { CrmService } from "../../../crm/application/services/crm.service";
import { OpenAiRagService } from "../../../knowledge/application/services/openai-rag.service";
import { LlmGatewayAdapter } from "../../infrastructure/adapters/llm-gateway.adapter";
import {
  AdContextInput,
  LlmTurnOutput,
  ProductLineKey,
  StructuredExtractionItem,
} from "../../domain/interfaces/llm-gateway.port";

export interface InMemorySessionState {
  sessionId: string;
  tenantSlug: string;
  status: "AI_ACTIVE" | "HUMAN_ACTIVE" | "CLOSED";
  activeProductKey: ProductLineKey | null;
  lastIntentLevel?: "ALTO" | "MEDIO" | "BAJO";
  adSummary?: string;
  broadcastContext?: string;
  incrementalSummary: string;
  messagesCount: number;
  extractedFields: StructuredExtractionItem[];
  history: Array<{
    role: "user" | "assistant" | "human_agent";
    content: string;
    createdAt: string;
  }>;
}

@Injectable()
export class ProcessInboundMessageUseCase {
  private readonly logger = new Logger(ProcessInboundMessageUseCase.name);
  private readonly sessions = new Map<string, InMemorySessionState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly crmService: CrmService,
    private readonly mcpRegistry: McpRegistryService,
    private readonly llmGateway: LlmGatewayAdapter,
    private readonly openAiRag: OpenAiRagService,
  ) {}

  getOrCreateMemorySession(
    sessionId: string,
    initialProductKey: ProductLineKey | null = null,
    tenantSlug = "clearminds",
  ): InMemorySessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.tenantSlug = tenantSlug || existing.tenantSlug;
      return existing;
    }

    const resource = initialProductKey
      ? (CLEARMINDS_MCP_RESOURCES.find(
          (r: McpResourceDefinition) => r.productKey === initialProductKey,
        ) ?? null)
      : null;

    const created: InMemorySessionState = {
      sessionId,
      tenantSlug,
      status: "AI_ACTIVE",
      activeProductKey: initialProductKey,
      incrementalSummary: "",
      messagesCount: 0,
      extractedFields: resource
        ? resource.requiredFields.map((key: string) => ({
            key,
            value: "Pendiente",
            status: "missing",
          }))
        : [],
      history: [],
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private async hydrateSessionFromSupabase(
    session: InMemorySessionState,
  ): Promise<void> {
    if (session.history.length > 0) {
      return;
    }

    try {
      const conv = await this.prisma.conversation.findUnique({
        where: { sessionId: session.sessionId },
        include: {
          messages: {
            orderBy: { createdAt: "desc" },
            take: 12,
          },
          summaries: {
            orderBy: { createdAt: "desc" },
            take: 1,
          },
          lead: true,
        },
      });

      if (!conv) {
        return;
      }

      session.history = conv.messages
        .slice()
        .reverse()
        .map((m) => ({
          role:
            m.senderType === "CUSTOMER"
              ? "user"
              : m.senderType === "HUMAN"
                ? "human_agent"
                : "assistant",
          content: m.content,
          createdAt: m.createdAt.toISOString(),
        }));
      session.messagesCount = conv.messages.length;

      if (conv.summaries[0]?.content) {
        session.incrementalSummary = conv.summaries[0].content;
      }

      const validProductKeys: ProductLineKey[] = [
        "custom_software",
        "krakedev_academy",
        "aws_certifications",
        "ai_assistants_b2b",
        "diplomado_ia_docencia",
      ];
      if (
        !session.activeProductKey &&
        conv.productLineId &&
        validProductKeys.includes(conv.productLineId as ProductLineKey)
      ) {
        session.activeProductKey = conv.productLineId as ProductLineKey;
      }

      session.status =
        conv.controlState === "HUMAN_ACTIVE"
          ? "HUMAN_ACTIVE"
          : conv.controlState === "CLOSED"
            ? "CLOSED"
            : "AI_ACTIVE";

      const dbIntent = conv.lead?.purchaseIntent?.toUpperCase();
      if (dbIntent === "ALTO" || dbIntent === "MEDIO" || dbIntent === "BAJO") {
        session.lastIntentLevel = dbIntent;
      }
    } catch {
      // Fallback cleanly to in-memory
    }
  }

  getSessionState(sessionId: string): InMemorySessionState {
    return this.getOrCreateMemorySession(sessionId);
  }

  private isWithinAdvisorHours(): boolean {
    const hourStr = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Guayaquil",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date());
    const hour = Number(hourStr) % 24;
    return hour >= 8 && hour < 17;
  }

  private isPureGreetingMessage(message: string): boolean {
    const normalized = message
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/(.)\1{2,}/g, "$1")
      .replace(/\s+/g, " ")
      .trim();

    if (!normalized) {
      return true;
    }

    const commercialKeywords =
      /\b(aws|krake\w*|cloud|architect|practitioner|diplomado\w*|docencia|docente\w*|profesor\w*|maestr\w*|movilis|software|curso\w*|certificacion\w*|programa\w*|precio\w*|costo\w*|valor\w*|promo\w*|descuento\w*|cupon\w*|navidad|naviden[oa]s?|matricula\w*|modulo\w*|horario\w*|temario\w*|syllabus|inscrib\w*|pagar|pago|reserva|empleo|campus|beca\w*|grupo\w*|asesor\w*|cita\w*|reunion\w*|ia|inteligencia\s+artificial|shopy|alfred|agente\w*|asistente\w*|automatiz\w*|chatbot\w*|b2b)\b/i;

    if (commercialKeywords.test(normalized)) {
      return false;
    }

    const words = normalized.split(" ");
    if (words.length > 6) {
      return false;
    }

    return /^(h?ol+[ai]*|hl|buen[ao]?s?(\s+(tardes?|noches?|dias?))?|wenas|bnas|buen\s+dia|saludos(\s+cordiales)?|hey|hi|hello|q\s*tal|que\s+(tal|mas)|como\s+estas|disculpa|una\s+consulta|info|informacion)(\s+(amigo|amiga|fidel|equipo|por\s+favor|porfa|xfavor|xfa|bro|estimad[oa]|como\s+estas|que\s+tal|q\s*tal|todo\s+bien|buen\s+dia|buenas\s+tardes|buenas\s+noches))*$/.test(
      normalized,
    );
  }

  private isShortAffirmationMessage(message: string): boolean {
    const normalized = message
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/(.)\1{2,}/g, "$1")
      .replace(/\s+/g, " ")
      .trim();

    if (!normalized || normalized.split(" ").length > 5) {
      return false;
    }

    return /^(si+|claro|dale|ok+|okay|listo|perfecto|por\s+favor|porfa|xfavor|xfa|explicame|cuentame|dime|por\s+supuesto|de\s+acuerdo|me\s+interesa)(\s+(por\s+favor|porfa|xfavor|xfa|explicame|cuentame|dime|claro|gracias|si+))*$/.test(
      normalized,
    );
  }

  private extractLastAssistantQuestion(
    history: Array<{ role: "user" | "assistant"; content: string }>,
  ): string | null {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].role === "assistant") {
        const matches = history[i].content.match(/[^.!?\n]*\?/g);
        if (matches && matches.length > 0) {
          return matches[matches.length - 1].trim();
        }
        return null;
      }
    }
    return null;
  }

  private isDirectEnrollmentOrPaymentIntent(message: string): boolean {
    const norm = message
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();

    if (
      /\bno\s+(me\s+)?(quiero|deseo|voy\s+a|quisiera)\s+(inscribir|matricular|pagar|comprar)/i.test(
        norm,
      )
    ) {
      return false;
    }

    return (
      /\b(ya\s+)?(me\s+)?(quiero|deseo|voy\s+a|quisiera)\s+(inscribir\w*|matricular\w*|pagar|registrar\w*|comprar|reservar(\s+mi)?\s+cupo)\b/i.test(
        norm,
      ) ||
      /\b(list[oa]\s+para\s+(inscribir\w*|matricular\w*|pagar)|quiero\s+hacer\s+el\s+pago|pasame\s+(los\s+)?datos\s+de\s+pago)\b/i.test(
        norm,
      )
    );
  }

  private applySalesIntentRubric(
    message: string,
    session: InMemorySessionState,
    llmOutput: LlmTurnOutput,
    isPureGreeting: boolean,
    answeredPendingQuestion: boolean,
  ): void {
    if (isPureGreeting) {
      llmOutput.intentLevel = "BAJO";
      return;
    }

    const norm = message
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();

    if (
      /\b(est[aá]\s+muy\s+caro|muy\s+caro|demasiado\s+caro|muy\s+costoso|fuera\s+de\s+mi\s+presupuesto)\b/i.test(
        norm,
      )
    ) {
      llmOutput.intentLevel = "BAJO";
      llmOutput.intentJustification =
        'Objeción de precio ("está muy caro"): intención bajada a BAJO según rúbrica comercial.';
      return;
    }

    if (
      /\b(lo\s+voy\s+a\s+pensar|luego\s+te\s+aviso|te\s+aviso|lo\s+pienso|despues\s+te\s+confirmo)\b/i.test(
        norm,
      )
    ) {
      const preserved = session.lastIntentLevel || llmOutput.intentLevel;
      llmOutput.intentLevel = preserved;
      llmOutput.handoffCategory = llmOutput.handoffCategory || "SALES_REQUEST";
      if (
        !llmOutput.mcpToolCalls.some(
          (t) => t.toolName === "transferir_a_humano",
        )
      ) {
        llmOutput.mcpToolCalls.push({
          toolName: "transferir_a_humano",
          arguments: { reason: "thinking_objection_advisor_followup" },
        });
      }
      llmOutput.intentJustification = `Objeción "lo voy a pensar / te aviso": se mantiene intención ${preserved} y se escala a asesor.`;
      return;
    }

    const words = norm
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const isPositiveInterest =
      /\b(si\s+me\s+interesa|si\s+quiero|acepto|asesor|inscrib|matricul|pago|pagar|link|cuenta)\b/i.test(
        norm,
      );

    if (
      session.lastIntentLevel &&
      !answeredPendingQuestion &&
      !isPositiveInterest &&
      words.length > 0 &&
      words.length <= 2 &&
      !message.includes("?")
    ) {
      if (session.lastIntentLevel === "ALTO") {
        llmOutput.intentLevel = "MEDIO";
        llmOutput.intentJustification =
          "Respuesta corta tras interés ALTO: se reduce un nivel a MEDIO según rúbrica comercial.";
      } else if (session.lastIntentLevel === "MEDIO") {
        llmOutput.intentLevel = "BAJO";
        llmOutput.intentJustification =
          "Respuesta corta tras interés MEDIO: se reduce un nivel a BAJO según rúbrica comercial.";
      }
    }
  }

  private isOptOutMessage(message: string): boolean {
    const norm = message
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!norm) {
      return false;
    }

    if (
      /^(stop|unsubscribe|baja|darme de baja|darse de baja|salir|cancelar suscripcion|cancelar mensajes)$/.test(
        norm,
      )
    ) {
      return true;
    }

    return /\b(no\s+(deseo|quiero)\s+recibir\s+mas\s+(mensajes\w*|informacion|notificaciones|promociones|publicidad)|no\s+recibir\s+mas\s+(mensajes\w*|informacion|notificaciones|promociones)|ya\s+no\s+(deseo|quiero)\s+(recibir\s+)?mas\s+(mensajes\w*|informacion)|no\s+me\s+(envien|manden|escriban)\s+mas(\s+mensajes\w*|\s+informacion)?|dejen\s+de\s+(escribir\w*|enviar\w*|mandar\w*|molestar\w*)|ya\s+no\s+me\s+(escriban|envien|manden)|dar(me)?\s+de\s+baja|eliminar\s+mi\s+(numero|contacto)|borren\s+mi\s+(numero|contacto))\b/.test(
      norm,
    );
  }

  private async buildAdSummary(
    adContext: AdContextInput,
    apiKey?: string,
    provider?: "gemini" | "openai",
  ): Promise<string> {
    const parts: string[] = [];

    if (adContext.campaignName?.trim()) {
      parts.push(`Campaña: "${adContext.campaignName.trim()}"`);
    }
    if (
      adContext.headline?.trim() &&
      !/^(https?:\/\/)?(api\.whatsapp\.com|wa\.me|facebook\.com)/i.test(
        adContext.headline.trim(),
      )
    ) {
      parts.push(`Título del anuncio: "${adContext.headline.trim()}"`);
    }
    if (adContext.body?.trim()) {
      parts.push(`Texto del anuncio: "${adContext.body.trim()}"`);
    }
    if (
      adContext.welcomeText?.trim() &&
      !adContext.welcomeText.includes(
        "Completa el siguiente formulario para registrarte",
      )
    ) {
      parts.push(`Saludo del anuncio: "${adContext.welcomeText.trim()}"`);
    }
    if (adContext.imageUrl?.trim()) {
      const visualText = await this.llmGateway.analyzeAdImage(
        adContext.imageUrl.trim(),
        adContext.sourceId,
        apiKey,
        provider,
      );
      if (visualText) {
        parts.push(
          `Contenido visual de la imagen del anuncio: "${visualText}"`,
        );
      }
    }

    return parts.join(" | ");
  }

  async setSessionStatus(
    sessionId: string,
    status: "AI_ACTIVE" | "HUMAN_ACTIVE" | "CLOSED",
  ) {
    const session = this.getOrCreateMemorySession(sessionId);
    session.status = status;

    try {
      await this.prisma.conversation.updateMany({
        where: { sessionId },
        data: {
          controlState: status,
          ...(status === "HUMAN_ACTIVE" || status === "CLOSED"
            ? { nextFollowUpAt: null }
            : {}),
        },
      });
    } catch {
      // Fallback in-memory
    }

    return {
      sessionId,
      status: session.status,
      message:
        status === "HUMAN_ACTIVE"
          ? "Modo Espejo activado (HUMAN_ACTIVE). Fidel escuchará en silencio sin responder al cliente."
          : status === "CLOSED"
            ? "Sesión cerrada (CLOSED). Fidel no enviará más respuestas ni seguimientos al cliente."
            : "Modo IA activado (AI_ACTIVE). Fidel retoma la atención automática.",
    };
  }

  async execute(params: {
    sessionId: string;
    message?: string;
    audioUrl?: string;
    audioMimeType?: string;
    provider: "gemini" | "openai";
    model: string;
    apiKey?: string;
    tenantApiKey?: string;
    tenantSlug?: string;
    activeProductKey?: ProductLineKey;
    senderRole?: "user" | "human_agent";
    customSystemPrompt?: string;
    trainingMode?: boolean;
    trainerName?: string;
    adContext?: AdContextInput;
    broadcastContext?: string;
  }) {
    // 0. Resolver empresa (Tenant) por x-tenant-key o tenantSlug
    const resolvedTenantSlug = await this.crmService.resolveTenantSlug(
      params.tenantApiKey,
      params.tenantSlug,
    );

    const session = this.getOrCreateMemorySession(
      params.sessionId,
      params.activeProductKey ?? null,
      resolvedTenantSlug,
    );
    await this.hydrateSessionFromSupabase(session);

    if (
      params.activeProductKey &&
      params.activeProductKey !== session.activeProductKey
    ) {
      session.activeProductKey = params.activeProductKey;
    }

    if (params.adContext && !session.adSummary) {
      const summary = await this.buildAdSummary(
        params.adContext,
        params.apiKey,
        params.provider,
      );
      if (summary) {
        session.adSummary = summary;
        this.logger.log(
          `[AdContext] session=${session.sessionId} sourceId=${params.adContext.sourceId || "n/a"} summaryLen=${summary.length}`,
        );
      } else {
        this.logger.warn(
          `[AdContext] session=${session.sessionId} recibido sin texto útil (sourceId=${params.adContext.sourceId || "n/a"})`,
        );
      }
    }

    if (params.broadcastContext?.trim()) {
      session.broadcastContext = params.broadcastContext.trim();
    }

    let effectiveMessage = (params.message || "").trim();
    let transcribedText: string | null = null;
    if (!effectiveMessage && params.audioUrl?.trim()) {
      transcribedText = await this.llmGateway.transcribeAudioFromUrl(
        params.audioUrl.trim(),
        params.audioMimeType,
        params.apiKey,
      );
      if (transcribedText?.trim()) {
        effectiveMessage = transcribedText.trim();
      } else {
        return {
          sessionId: session.sessionId,
          tenantSlug: resolvedTenantSlug,
          tenantName: resolvedTenantSlug,
          status: session.status,
          transcribedText: null,
          replyText:
            "No pude escuchar bien tu nota de voz.\n\n¿Me podrías escribir tu consulta o enviarla de nuevo? 😊",
          detectedProductKey: session.activeProductKey,
          intentLevel: "BAJO",
          extractedFields: session.extractedFields,
          handoffRequested: false,
          handoffCategory: null,
          mcpExecutions: [],
        };
      }
    }

    const previousMessages = session.history;
    const isFirstInteraction = previousMessages.length === 0;
    const lastPrevMsg =
      previousMessages.length > 0
        ? previousMessages[previousMessages.length - 1]
        : null;
    const hoursSinceLastMessage = lastPrevMsg
      ? (Date.now() - new Date(lastPrevMsg.createdAt).getTime()) /
        (1000 * 60 * 60)
      : null;

    const incomingRole = params.senderRole || "user";
    session.history.push({
      role: incomingRole,
      content: effectiveMessage,
      createdAt: new Date().toISOString(),
    });
    session.messagesCount += 1;

    if (
      session.status === "HUMAN_ACTIVE" ||
      session.status === "CLOSED" ||
      incomingRole === "human_agent"
    ) {
      if (incomingRole === "human_agent") {
        session.status = "HUMAN_ACTIVE";
      }
      return {
        sessionId: session.sessionId,
        tenantSlug: resolvedTenantSlug,
        status: session.status,
        ignoredByAi: true,
        replyText: null,
        detectedProductKey: session.activeProductKey,
        productSwitched: false,
        incrementalSummary: session.incrementalSummary,
        extractedFields: session.extractedFields,
        mcpExecutions: [],
        notice:
          session.status === "CLOSED"
            ? "Sesión cerrada por baja del usuario (CLOSED). Fidel no responderá automáticamente."
            : "Mensaje registrado en Modo Espejo (HUMAN_ACTIVE). Fidel actualizó el contexto silenciosamente sin interrumpir al asesor humano.",
      };
    }

    const tenantConfig =
      await this.crmService.getTenantConfig(resolvedTenantSlug);

    if (
      incomingRole === "user" &&
      !params.trainingMode &&
      this.isOptOutMessage(effectiveMessage)
    ) {
      const optOutReply =
        "Entendido, hemos registrado tu solicitud y ya no recibirás más mensajes por este medio. ¡Que tengas un excelente día!";
      session.status = "CLOSED";
      session.history.push({
        role: "assistant",
        content: optOutReply,
        createdAt: new Date().toISOString(),
      });
      session.messagesCount += 1;

      await this.persistTurnInSupabase({
        sessionId: session.sessionId,
        tenantId: tenantConfig.tenant.id,
        productKey: session.activeProductKey,
        controlState: "CLOSED",
        userMessage: effectiveMessage,
        aiReply: optOutReply,
        intentLevel: "BAJO",
        nextAction: "No enviar más mensajes comerciales (opt-out registrado).",
        extractedFields: session.extractedFields,
        mcpExecutions: [],
      });

      return {
        sessionId: session.sessionId,
        tenantSlug: resolvedTenantSlug,
        tenantName: tenantConfig.tenant.name,
        status: session.status,
        optedOut: true,
        ...(transcribedText ? { transcribedText } : {}),
        replyText: optOutReply,
        detectedProductKey: session.activeProductKey,
        previousProductKey: session.activeProductKey,
        productSwitched: false,
        intentLevel: "BAJO",
        intentJustification:
          "Solicitud explícita de baja (opt-out) por parte del contacto.",
        extractedFields: session.extractedFields,
        nextAction: "No enviar más mensajes comerciales (opt-out registrado).",
        handoffRequested: false,
        handoffCategory: null,
        withinBusinessHours: this.isWithinAdvisorHours(),
        incrementalSummary: session.incrementalSummary,
        summaryUpdated: false,
        mcpExecutions: [],
      };
    }
    const isClearMinds = resolvedTenantSlug === "clearminds";

    const allBrochuresContext = isClearMinds
      ? CLEARMINDS_MCP_RESOURCES.map(
          (r: McpResourceDefinition) =>
            `### [${r.productKey}] ${r.name}\nCampos requeridos: ${r.requiredFields.join(", ")}\n${r.content}`,
        ).join("\n\n")
      : tenantConfig.productLines && tenantConfig.productLines.length > 0
        ? tenantConfig.productLines
            .map((p: Record<string, unknown>) =>
              "id" in p
                ? `### [${String(p.id)}] ${String(p.name)}\n${String(p.systemInstructions)}`
                : `### [${String(p.key)}] ${String(p.title)}\n${String(p.brochureContext)}`,
            )
            .join("\n\n")
        : "Usa estrictamente la información y datos contextuales proporcionados en la conversación.";

    const activeResource = session.activeProductKey
      ? (CLEARMINDS_MCP_RESOURCES.find(
          (r: McpResourceDefinition) =>
            r.productKey === session.activeProductKey,
        ) ?? null)
      : null;

    const activeRulesBlock =
      await this.crmService.getActiveTrainingRulesBlock(resolvedTenantSlug);
    const todayEcuador = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Guayaquil",
    }).format(new Date());

    const ragInfo =
      await this.openAiRag.getActiveVectorStoreInfo(resolvedTenantSlug);
    const useRagFirst =
      params.provider === "openai" &&
      Boolean(ragInfo.vectorStoreId) &&
      ragInfo.readyDocumentsCount > 0;

    const ragCatalogSummary = isClearMinds
      ? CLEARMINDS_MCP_RESOURCES.map(
          (r: McpResourceDefinition) =>
            `- [${r.productKey}] ${r.name} (Campos CRM: ${r.requiredFields.join(", ")})`,
        ).join("\n")
      : (tenantConfig.productLines || [])
          .map(
            (p: Record<string, unknown>) =>
              `- [${String(p.id || p.key)}] ${String(p.name || p.title)}`,
          )
          .join("\n");

    const knowledgeSection = useRagFirst
      ? `LÍNEAS DE NEGOCIO PARA CLASIFICACIÓN CRM:\n${ragCatalogSummary || "- General"}\n\nFUENTE PRINCIPAL DE CONOCIMIENTO (RAG VECTOR STORE ACTIVO - ${ragInfo.readyDocumentsCount} documento(s)):\n- PASO 1: Aplica obligatoriamente el MANUAL DE COMPORTAMIENTO GLOBAL Y POLÍTICAS de arriba en tono, extensión, formato y flujo.\n- PASO 2: Identifica de qué producto o promoción trata la conversación y usa OBLIGATORIAMENTE file_search para extraer SOLO los datos reales de los documentos del RAG.\n- JERARQUÍA OBLIGATORIA: Ante cualquier diferencia de precios, fechas, horarios o promociones entre POLÍTICAS y los documentos recuperados por file_search (RAG), PREVALECEN SIEMPRE los documentos del RAG y las REGLAS APRENDIDAS activas.\n- PROHIBIDO responder con datos, precios, promociones o beneficios que NO aparezcan literalmente en los documentos recuperados para la fecha actual (${todayEcuador}).\n- Si una promoción o dato consultado no aparece vigente en los documentos del RAG, dilo con honestidad y escala a un asesor humano.`
      : `CATÁLOGO / CONOCIMIENTO:\n${allBrochuresContext}`;

    const systemPrompt =
      params.customSystemPrompt?.trim() ||
      `Eres ${tenantConfig.tenant.agentName}, ${tenantConfig.tenant.agentRole} de la empresa "${tenantConfig.tenant.name}" (tenant: ${resolvedTenantSlug}).\nFECHA ACTUAL (Ecuador): ${todayEcuador} — úsala para validar si una promoción o fecha de inicio está vigente.\nTONO: ${tenantConfig.tenant.tone}\n\nMANUAL DE COMPORTAMIENTO GLOBAL Y POLÍTICAS (OBLIGATORIO EN CADA RESPUESTA):\n${tenantConfig.tenant.globalRules}\n\nREGLA OBLIGATORIA DE FIDELIDAD DE DATOS:\n- Obedece estrictamente los datos confirmados en los documentos del RAG (file_search), CATÁLOGO / CONOCIMIENTO y REGLAS APRENDIDAS.\n- NUNCA inventes fechas de inicio, duraciones, horarios, precios, promociones, descuentos, cuentas bancarias, links de pago ni inclusión de vouchers.\n\n${knowledgeSection}${activeRulesBlock}`;

    const recentHistory = session.history.slice(-8, -1).map((h) => ({
      role: (h.role === "user" ? "user" : "assistant") as "user" | "assistant",
      content: h.content,
    }));

    if (params.trainingMode) {
      const trainingOut = await this.llmGateway.generateTrainingTurn({
        provider: params.provider,
        model: params.model,
        apiKey: params.apiKey,
        systemPrompt,
        vectorStoreId: useRagFirst ? ragInfo.vectorStoreId : null,
        recentHistory,
        userMessage: effectiveMessage,
      });

      let savedRule: Record<string, unknown> | null = null;
      if (trainingOut.mode === "CORRECTION" && trainingOut.learnedRule) {
        try {
          const created = await this.crmService.createTrainingRule(
            resolvedTenantSlug,
            {
              instruction: trainingOut.learnedRule.instruction,
              category: trainingOut.learnedRule.category,
              sourceFeedback: effectiveMessage,
              createdByName: params.trainerName || "Entrenador",
            },
          );
          savedRule = created.rule as unknown as Record<string, unknown>;
        } catch (err) {
          this.logger.warn(
            `No se pudo guardar regla aprendida: ${(err as Error).message}`,
          );
        }
      }

      session.history.push({
        role: "assistant",
        content: trainingOut.reply,
        createdAt: new Date().toISOString(),
      });

      await this.persistTurnInSupabase({
        sessionId: session.sessionId,
        tenantId: tenantConfig.tenant.id,
        productKey: session.activeProductKey,
        controlState: session.status,
        userMessage: effectiveMessage,
        aiReply: trainingOut.reply,
        intentLevel: "MEDIO",
        nextAction: "Continuar roleplay / entrenamiento",
        extractedFields: session.extractedFields,
        mcpExecutions: [],
      });

      return {
        sessionId: session.sessionId,
        tenantSlug: resolvedTenantSlug,
        tenantName: tenantConfig.tenant.name,
        status: session.status,
        trainingMode: trainingOut.mode,
        replyText: trainingOut.reply,
        learnedRule: savedRule,
        detectedProductKey: session.activeProductKey,
        productSwitched: false,
        intentLevel: "MEDIO",
        intentJustification: `Sesión en Modo Entrenamiento (${trainingOut.mode})`,
        extractedFields: session.extractedFields,
        nextAction: "Continuar roleplay / entrenamiento",
        incrementalSummary: session.incrementalSummary,
        mcpExecutions: [],
      };
    }

    const hasPriorCommercialContext = Boolean(
      session.activeProductKey ||
        session.adSummary ||
        session.broadcastContext ||
        params.broadcastContext?.trim(),
    );
    const isPureGreetingWithoutContext =
      !hasPriorCommercialContext &&
      this.isPureGreetingMessage(effectiveMessage);
    const effectiveUseRagFirst = useRagFirst && !isPureGreetingWithoutContext;
    const pendingQuestionAnswered =
      !isPureGreetingWithoutContext &&
      this.isShortAffirmationMessage(effectiveMessage)
        ? this.extractLastAssistantQuestion(recentHistory)
        : null;

    const llmOutput = await this.llmGateway.generateCommercialTurn({
      provider: params.provider,
      model: params.model,
      apiKey: params.apiKey,
      systemPrompt,
      activeProductKey: session.activeProductKey,
      requiredFields: activeResource ? activeResource.requiredFields : [],
      incrementalSummary: session.incrementalSummary,
      adSummary: session.adSummary,
      broadcastContext:
        params.broadcastContext?.trim() || session.broadcastContext,
      vectorStoreId: effectiveUseRagFirst ? ragInfo.vectorStoreId : null,
      useRagFirst: effectiveUseRagFirst,
      isFirstInteraction,
      hoursSinceLastMessage,
      isPureGreetingWithoutContext,
      pendingQuestionAnswered,
      previousIntentLevel: session.lastIntentLevel ?? null,
      recentHistory,
      userMessage: effectiveMessage,
    });

    this.applySalesIntentRubric(
      effectiveMessage,
      session,
      llmOutput,
      isPureGreetingWithoutContext,
      Boolean(pendingQuestionAnswered),
    );

    const previousProductKey = session.activeProductKey;
    const productSwitched =
      !isPureGreetingWithoutContext &&
      previousProductKey !== null &&
      llmOutput.detectedProductKey !== previousProductKey;
    if (isPureGreetingWithoutContext) {
      session.activeProductKey = null;
      session.extractedFields = [];
    } else {
      session.activeProductKey = llmOutput.detectedProductKey;
      if (llmOutput.extractedFields.length > 0) {
        session.extractedFields = llmOutput.extractedFields;
      } else if (llmOutput.detectedProductKey) {
        const detectedResource = CLEARMINDS_MCP_RESOURCES.find(
          (r: McpResourceDefinition) =>
            r.productKey === llmOutput.detectedProductKey,
        );
        session.extractedFields = detectedResource
          ? detectedResource.requiredFields.map((key: string) => ({
              key,
              value: "Pendiente",
              status: "missing" as const,
            }))
          : [];
      }
    }

    const mcpExecutions: McpToolExecutionResult[] = [];
    let handoffRequested = false;

    const alreadyHasHandoff = llmOutput.mcpToolCalls.some(
      (t) => t.toolName === "transferir_a_humano",
    );
    if (
      this.isDirectEnrollmentOrPaymentIntent(effectiveMessage) &&
      !alreadyHasHandoff
    ) {
      llmOutput.mcpToolCalls.push({
        toolName: "transferir_a_humano",
        arguments: { reason: "direct_enrollment_intent" },
      });
      llmOutput.handoffCategory = "SALES_REQUEST";
      llmOutput.intentLevel = "ALTO";
      llmOutput.replyText =
        "¡Perfecto! Te comunico en este mismo momento con uno de nuestros asesores especializados para que coordinen los detalles. Dame un segundo por favor 🤝";
    }

    for (const toolCall of llmOutput.mcpToolCalls) {
      const execResult = await this.mcpRegistry.executeTool(toolCall.toolName, {
        ...toolCall.arguments,
        sessionId: session.sessionId,
        productKey: toolCall.arguments.productKey ?? session.activeProductKey,
      });
      mcpExecutions.push(execResult);

      if (toolCall.toolName === "transferir_a_humano") {
        handoffRequested = true;
      }
    }

    session.lastIntentLevel = llmOutput.intentLevel;

    const withinBusinessHours = this.isWithinAdvisorHours();
    if (handoffRequested && !withinBusinessHours) {
      const alreadyHasScheduleNotice =
        llmOutput.replyText.includes("8:00") ||
        llmOutput.replyText.includes("5:00");
      if (!alreadyHasScheduleNotice) {
        llmOutput.replyText = `${llmOutput.replyText}\n\n📌 Ten en cuenta que nuestros asesores atienden de 8:00 a.m. a 5:00 p.m., por lo que tu solicitud ya quedó asignada y un asesor se comunicará contigo dentro del horario establecido.`;
      }
    }

    const capturedMap: Record<string, string> = {};
    for (const item of llmOutput.extractedFields) {
      if (
        item.status !== "missing" &&
        item.value &&
        item.value !== "Pendiente"
      ) {
        capturedMap[item.key] = item.value;
      }
    }

    if (Object.keys(capturedMap).length > 0) {
      const crmSync = await this.mcpRegistry.executeTool("registrar_lead_crm", {
        sessionId: session.sessionId,
        productKey: session.activeProductKey,
        intentLevel: llmOutput.intentLevel,
        extractedFields: capturedMap,
      });
      mcpExecutions.push(crmSync);
    }

    session.history.push({
      role: "assistant",
      content: llmOutput.replyText,
      createdAt: new Date().toISOString(),
    });
    session.messagesCount += 1;

    // Persistir conversación y mensajes en Supabase garantizando programación de seguimiento
    await this.persistTurnInSupabase({
      sessionId: session.sessionId,
      tenantId: tenantConfig.tenant.id,
      productKey: session.activeProductKey,
      controlState: session.status,
      userMessage: effectiveMessage,
      aiReply: llmOutput.replyText,
      intentLevel: llmOutput.intentLevel,
      nextAction: llmOutput.nextAction,
      extractedFields: session.extractedFields,
      mcpExecutions,
    });

    const summaryInterval = tenantConfig.tenant.summaryInterval || 5;
    let summaryUpdated = false;
    if (
      session.messagesCount >= summaryInterval &&
      session.messagesCount % summaryInterval <= 1
    ) {
      session.incrementalSummary = await this.llmGateway.generateSummary(
        params.provider,
        params.model,
        params.apiKey,
        session.incrementalSummary,
        session.history.slice(-6),
      );
      summaryUpdated = true;
    }

    return {
      sessionId: session.sessionId,
      tenantSlug: resolvedTenantSlug,
      tenantName: tenantConfig.tenant.name,
      status: session.status,
      ...(transcribedText ? { transcribedText } : {}),
      replyText: llmOutput.replyText,
      detectedProductKey: session.activeProductKey,
      previousProductKey,
      productSwitched,
      intentLevel: llmOutput.intentLevel,
      intentJustification: llmOutput.intentJustification,
      extractedFields: session.extractedFields,
      nextAction: llmOutput.nextAction,
      handoffRequested,
      handoffCategory:
        llmOutput.handoffCategory ||
        (handoffRequested ? "SALES_REQUEST" : null),
      withinBusinessHours,
      incrementalSummary: session.incrementalSummary,
      summaryUpdated,
      mcpExecutions,
      metrics: {
        provider: params.provider,
        model: params.model,
        inputTokens: llmOutput.inputTokens,
        outputTokens: llmOutput.outputTokens,
        latencyMs: llmOutput.latencyMs,
      },
    };
  }

  private async persistTurnInSupabase(data: {
    sessionId: string;
    tenantId: string;
    productKey: string | null;
    controlState: string;
    userMessage: string;
    aiReply: string;
    intentLevel: string;
    nextAction: string;
    extractedFields: StructuredExtractionItem[];
    mcpExecutions: McpToolExecutionResult[];
  }): Promise<void> {
    try {
      const validProductLine = data.productKey
        ? await this.prisma.productLine.findUnique({
            where: { id: data.productKey },
          })
        : null;

      const now = new Date();
      // Seguimientos automáticos por inactividad deshabilitados por solicitud comercial.
      const firstFollowUpAt = null;

      const conversation = await this.prisma.conversation.upsert({
        where: { sessionId: data.sessionId },
        update: {
          productLineId: validProductLine ? data.productKey : null,
          controlState: data.controlState,
          followUpStage: 0,
          lastCustomerMessageAt: now,
          lastAiReplyAt: now,
          nextFollowUpAt: firstFollowUpAt,
        },
        create: {
          sessionId: data.sessionId,
          tenantId: data.tenantId,
          productLineId: validProductLine ? data.productKey : null,
          controlState: data.controlState,
          followUpStage: 0,
          lastCustomerMessageAt: now,
          lastAiReplyAt: now,
          nextFollowUpAt: firstFollowUpAt,
        },
      });

      await this.prisma.message.createMany({
        data: [
          {
            conversationId: conversation.id,
            senderType: "CUSTOMER",
            content: data.userMessage,
          },
          {
            conversationId: conversation.id,
            senderType: "AI",
            content: data.aiReply,
            extractionJson: JSON.stringify(data.extractedFields),
            toolCallJson:
              data.mcpExecutions.length > 0
                ? JSON.stringify(data.mcpExecutions)
                : null,
          },
        ],
      });

      await this.prisma.lead.upsert({
        where: { conversationId: conversation.id },
        update: {
          productLineId: validProductLine ? data.productKey : null,
          purchaseIntent: data.intentLevel.toLowerCase(),
          suggestedAction: data.nextAction,
          extractedDataJson: JSON.stringify(data.extractedFields),
        },
        create: {
          conversationId: conversation.id,
          productLineId: validProductLine ? data.productKey : null,
          purchaseIntent: data.intentLevel.toLowerCase(),
          suggestedAction: data.nextAction,
          extractedDataJson: JSON.stringify(data.extractedFields),
        },
      });
    } catch (err) {
      this.logger.warn(
        `Error no bloqueante al persistir turno en Supabase: ${(err as Error).message}`,
      );
    }
  }

  async runSandboxTrainingTurn(params: {
    tenantApiKey?: string;
    tenantSlug?: string;
    message: string;
    history?: Array<{ role: "trainer" | "fidel"; text: string }>;
    trainerName?: string;
  }) {
    const resolvedTenantSlug = await this.crmService.resolveTenantSlug(
      params.tenantApiKey,
      params.tenantSlug,
    );
    const tenantConfig =
      await this.crmService.getTenantConfig(resolvedTenantSlug);
    const isClearMinds = resolvedTenantSlug === "clearminds";

    const allBrochuresContext = isClearMinds
      ? CLEARMINDS_MCP_RESOURCES.map(
          (r: McpResourceDefinition) =>
            `### [${r.productKey}] ${r.name}\nCampos requeridos: ${r.requiredFields.join(", ")}\n${r.content}`,
        ).join("\n\n")
      : tenantConfig.productLines && tenantConfig.productLines.length > 0
        ? tenantConfig.productLines
            .map((p: Record<string, unknown>) =>
              "id" in p
                ? `### [${String(p.id)}] ${String(p.name)}\n${String(p.systemInstructions)}`
                : `### [${String(p.key)}] ${String(p.title)}\n${String(p.brochureContext)}`,
            )
            .join("\n\n")
        : "Usa estrictamente la información y datos contextuales proporcionados.";

    const activeRulesBlock =
      await this.crmService.getActiveTrainingRulesBlock(resolvedTenantSlug);
    const defaultProvider = this.llmGateway.getDefaultProvider();
    const defaultModel = this.llmGateway.getDefaultModel(defaultProvider);
    const ragInfo =
      await this.openAiRag.getActiveVectorStoreInfo(resolvedTenantSlug);
    const useRagFirst =
      defaultProvider === "openai" &&
      Boolean(ragInfo.vectorStoreId) &&
      ragInfo.readyDocumentsCount > 0;
    const todayEcuador = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Guayaquil",
    }).format(new Date());

    const systemPrompt = `Eres ${tenantConfig.tenant.agentName}, ${tenantConfig.tenant.agentRole} de la empresa "${tenantConfig.tenant.name}" (tenant: ${resolvedTenantSlug}).\nFECHA ACTUAL (Ecuador): ${todayEcuador}\nTONO: ${tenantConfig.tenant.tone}\n\nMANUAL DE COMPORTAMIENTO GLOBAL Y POLÍTICAS (OBLIGATORIO EN CADA RESPUESTA):\n${tenantConfig.tenant.globalRules}\n\n${useRagFirst ? "Usa file_search (RAG Vector Store) para consultar únicamente datos de productos, promociones, precios y condiciones de la conversación." : `CATÁLOGO / CONOCIMIENTO:\n${allBrochuresContext}`}${activeRulesBlock}`;

    const recentHistory = (params.history || []).slice(-12).map((h) => ({
      role: (h.role === "fidel" ? "assistant" : "user") as "user" | "assistant",
      content: h.text,
    }));

    const out = await this.llmGateway.generateTrainingTurn({
      provider: defaultProvider,
      model: defaultModel,
      systemPrompt,
      vectorStoreId: useRagFirst ? ragInfo.vectorStoreId : null,
      recentHistory,
      userMessage: params.message,
    });

    let savedRule: Record<string, unknown> | null = null;
    if (out.mode === "CORRECTION" && out.learnedRule) {
      try {
        const created = await this.crmService.createTrainingRule(
          resolvedTenantSlug,
          {
            instruction: out.learnedRule.instruction,
            category: out.learnedRule.category,
            sourceFeedback: params.message,
            createdByName: params.trainerName || "Entrenador",
          },
        );
        savedRule = created.rule as unknown as Record<string, unknown>;
      } catch (err) {
        this.logger.warn(
          `No se pudo guardar regla sandbox: ${(err as Error).message}`,
        );
      }
    }

    return {
      ok: true,
      text: out.reply,
      mode: out.mode,
      learnedRule: savedRule,
    };
  }
}
