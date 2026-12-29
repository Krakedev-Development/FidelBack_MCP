import { ConfigService } from "@nestjs/config";
import { EnvironmentVariables } from "../../../../context/config/app.config";
import {
  LlmTurnInput,
  LlmTurnOutput,
} from "../../domain/interfaces/llm-gateway.port";
import { LlmGatewayAdapter } from "../../infrastructure/adapters/llm-gateway.adapter";
import { ProcessInboundMessageUseCase } from "./process-inbound-message.use-case";

describe("ProcessInboundMessageUseCase & LlmGatewayAdapter onboarding/timing rules", () => {
  const createDeps = () => {
    const prisma = {
      conversation: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: "conv-1" }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      message: {
        create: jest.fn().mockResolvedValue({}),
      },
      conversationAnalytics: {
        upsert: jest.fn().mockResolvedValue({}),
      },
    };

    const crmService = {
      resolveTenantSlug: jest.fn().mockResolvedValue("clearminds"),
      getTenantConfig: jest.fn().mockResolvedValue({
        tenant: {
          id: "tenant-1",
          slug: "clearminds",
          name: "Clear Minds",
          agentName: "Fidel",
          agentRole: "Asesor Comercial",
          tone: "cercano",
          globalRules: "Reglas base",
          summaryInterval: 99,
        },
        productLines: [],
      }),
      getActiveTrainingRulesBlock: jest.fn().mockResolvedValue(""),
    };

    const mcpRegistry = {
      executeTool: jest
        .fn()
        .mockResolvedValue({ toolName: "registrar_lead_crm", ok: true }),
    };

    const capturedInputs: LlmTurnInput[] = [];
    const llmGateway = {
      generateCommercialTurn: jest.fn(
        async (input: LlmTurnInput): Promise<LlmTurnOutput> => {
          capturedInputs.push(input);
          return {
            replyText:
              "¡Hola! Soy Fidel de Clear Minds. ¿En qué área te puedo ayudar hoy? 😊",
            detectedProductKey: "krakedev_academy",
            intentLevel: "BAJO",
            intentJustification: "Saludo inicial",
            extractedFields: [],
            nextAction: "Identificar interés",
            handoffCategory: null,
            mcpToolCalls: [],
            inputTokens: 10,
            outputTokens: 10,
            latencyMs: 5,
          };
        },
      ),
      analyzeAdImage: jest.fn().mockResolvedValue(null),
      generateSummary: jest.fn().mockResolvedValue(""),
    };

    const openAiRag = {
      getActiveVectorStoreInfo: jest.fn().mockResolvedValue({
        vectorStoreId: "vs_test_123",
        readyDocumentsCount: 4,
      }),
    };

    const useCase = new ProcessInboundMessageUseCase(
      prisma as never,
      crmService as never,
      mcpRegistry as never,
      llmGateway as never,
      openAiRag as never,
    );

    return { useCase, capturedInputs };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('flags bare greeting "Ola" with no context as first interaction and pure greeting without locking product or calling RAG', async () => {
    const { useCase, capturedInputs } = createDeps();

    const result = await useCase.execute({
      sessionId: "sess-ola-1",
      message: "Ola",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].isFirstInteraction).toBe(true);
    expect(capturedInputs[0].hoursSinceLastMessage).toBeNull();
    expect(capturedInputs[0].isPureGreetingWithoutContext).toBe(true);
    expect(capturedInputs[0].useRagFirst).toBe(false);
    expect(capturedInputs[0].vectorStoreId).toBeNull();
    expect(result.detectedProductKey).toBeNull();
    expect(useCase.getSessionState("sess-ola-1").activeProductKey).toBeNull();
  });

  it("keeps RAG enabled and marks first interaction on first message with product query", async () => {
    const { useCase, capturedInputs } = createDeps();

    const result = await useCase.execute({
      sessionId: "sess-aws-1",
      message:
        "¡Hola! deseo información sobre AWS Solutions Architect y el descuento.",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].isFirstInteraction).toBe(true);
    expect(capturedInputs[0].isPureGreetingWithoutContext).toBe(false);
    expect(capturedInputs[0].useRagFirst).toBe(true);
    expect(capturedInputs[0].vectorStoreId).toBe("vs_test_123");
    expect(result.detectedProductKey).toBe("krakedev_academy");
  });

  it("computes active conversation (< 6h) vs idle resumption (>= 6h) from previous message timestamp", async () => {
    const { useCase, capturedInputs } = createDeps();
    const session = useCase.getOrCreateMemorySession(
      "sess-time-1",
      "aws_certifications",
      "clearminds",
    );

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    session.history.push({
      role: "assistant",
      content: "Mensaje previo",
      createdAt: twoHoursAgo,
    });

    await useCase.execute({
      sessionId: "sess-time-1",
      message: "Cuál es el horario?",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs[0].isFirstInteraction).toBe(false);
    expect(capturedInputs[0].hoursSinceLastMessage).toBeLessThan(6);

    const sevenHoursAgo = new Date(
      Date.now() - 7 * 60 * 60 * 1000,
    ).toISOString();
    const state = useCase.getSessionState("sess-time-1");
    state.history[state.history.length - 1].createdAt = sevenHoursAgo;

    await useCase.execute({
      sessionId: "sess-time-1",
      message: "Hola de nuevo, aún hay cupos?",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs[1].isFirstInteraction).toBe(false);
    expect(capturedInputs[1].hoursSinceLastMessage).toBeGreaterThanOrEqual(6);
  });

  it("injects first-contact, 6h-resumption, active-conversation, and pure-greeting guard instructions into LlmGatewayAdapter prompt", async () => {
    const sentSystemPrompts: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      sentSystemPrompts.push(body.messages?.[0]?.content || "");
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  respuesta_chat: "Hola",
                  linea_detectada: "krakedev_academy",
                  intencion: "BAJO",
                  extraccion: [],
                  siguiente_accion: "Preguntar",
                  fuera_de_alcance: false,
                  motivo_escalamiento: null,
                  mcp_tool_calls: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      } as unknown as Response;
    });

    const configService = {
      get: jest.fn((key: string) =>
        key === "OPENAI_API_KEY" ? "test-key" : "",
      ),
    } as unknown as ConfigService<EnvironmentVariables, true>;

    const adapter = new LlmGatewayAdapter(configService);

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: null,
      requiredFields: [],
      incrementalSummary: "",
      isFirstInteraction: true,
      hoursSinceLastMessage: null,
      isPureGreetingWithoutContext: true,
      recentHistory: [],
      userMessage: "Ola",
    });

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: "aws_certifications",
      requiredFields: ["programa_aws"],
      incrementalSummary: "",
      isFirstInteraction: false,
      hoursSinceLastMessage: 7.5,
      isPureGreetingWithoutContext: false,
      recentHistory: [],
      userMessage: "Hola, sigo interesado",
    });

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: "aws_certifications",
      requiredFields: ["programa_aws"],
      incrementalSummary: "",
      isFirstInteraction: false,
      hoursSinceLastMessage: 0.5,
      isPureGreetingWithoutContext: false,
      recentHistory: [],
      userMessage: "Cuánto dura?",
    });

    expect(sentSystemPrompts[0]).toContain("PRIMER CONTACTO DEL CLIENTE");
    expect(sentSystemPrompts[0]).toContain(
      "SALUDO INICIAL SIN CONTEXTO DE PRODUCTO NI ANUNCIO",
    );
    expect(sentSystemPrompts[0]).toContain("PROHIBIDO asumir KrakeDev, AWS");

    expect(sentSystemPrompts[1]).toContain(
      "REANUDACIÓN TRAS 7 HORAS SIN HABLAR",
    );
    expect(sentSystemPrompts[2]).toContain("CONVERSACIÓN ACTIVA (< 6 HORAS)");
    expect(sentSystemPrompts[0]).toContain("ANTI-REPETICIÓN Y AVANCE REAL");
  });

  it("treats misspelled and informal greetings without context as pure greetings without RAG", async () => {
    const { useCase, capturedInputs } = createDeps();

    for (const [idx, greeting] of [
      "Holaa",
      "Buens",
      "q tal",
      "wenas",
    ].entries()) {
      await useCase.execute({
        sessionId: `sess-typo-${idx}`,
        message: greeting,
        provider: "openai",
        model: "gpt-4.1-mini",
      });
    }

    expect(capturedInputs).toHaveLength(4);
    for (const input of capturedInputs) {
      expect(input.isPureGreetingWithoutContext).toBe(true);
      expect(input.useRagFirst).toBe(false);
      expect(input.vectorStoreId).toBeNull();
    }
  });

  it("extracts pendingQuestionAnswered on short affirmations and injects CONTINUIDAD DE CONFIRMACIÓN CORTA", async () => {
    const { useCase, capturedInputs } = createDeps();
    const session = useCase.getOrCreateMemorySession(
      "sess-loop-1",
      "krakedev_academy",
      "clearminds",
    );
    const recentTime = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    session.history.push(
      {
        role: "user",
        content: "Xfavor ayudame explicando horarios si",
        createdAt: recentTime,
      },
      {
        role: "assistant",
        content:
          "Las tutorías son de lunes a domingo de 10h00 a 22h00.\n\n¿Quieres que te explique cómo es el acompañamiento en las tutorías?",
        createdAt: recentTime,
      },
    );

    await useCase.execute({
      sessionId: "sess-loop-1",
      message: "Si xfavor",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs[0].pendingQuestionAnswered).toBe(
      "¿Quieres que te explique cómo es el acompañamiento en las tutorías?",
    );

    const sentPrompts: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      sentPrompts.push(body.messages?.[0]?.content || "");
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  respuesta_chat:
                    "Tienes asesoría por chat y revisión al final de cada módulo.",
                  linea_detectada: "krakedev_academy",
                  intencion: "MEDIO",
                  extraccion: [],
                  siguiente_accion: "Preguntar por otro eje",
                  fuera_de_alcance: false,
                  motivo_escalamiento: null,
                  mcp_tool_calls: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      } as unknown as Response;
    });

    const configService = {
      get: jest.fn((key: string) =>
        key === "OPENAI_API_KEY" ? "test-key" : "",
      ),
    } as unknown as ConfigService<EnvironmentVariables, true>;

    const adapter = new LlmGatewayAdapter(configService);
    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: "krakedev_academy",
      requiredFields: ["nombre"],
      incrementalSummary: "",
      isFirstInteraction: false,
      hoursSinceLastMessage: 0.03,
      isPureGreetingWithoutContext: false,
      pendingQuestionAnswered: capturedInputs[0].pendingQuestionAnswered,
      recentHistory: [],
      userMessage: "Si xfavor",
    });

    expect(sentPrompts[0]).toContain("CONTINUIDAD DE CONFIRMACIÓN CORTA");
    expect(sentPrompts[0]).toContain(
      "¿Quieres que te explique cómo es el acompañamiento en las tutorías?",
    );
    expect(sentPrompts[0]).toContain("PROHIBIDO volver a repetir horarios");
  });

  it("recognizes diplomado_ia_docencia keywords on initial message so RAG stays enabled", async () => {
    const { useCase, capturedInputs } = createDeps();

    await useCase.execute({
      sessionId: "sess-diplomado-1",
      message: "Hola, información del diplomado para docentes",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs[0].isFirstInteraction).toBe(true);
    expect(capturedInputs[0].isPureGreetingWithoutContext).toBe(false);
    expect(capturedInputs[0].useRagFirst).toBe(true);
    expect(capturedInputs[0].vectorStoreId).toBe("vs_test_123");
    expect(capturedInputs[0].systemPrompt).toContain("diplomado_ia_docencia");
  });

  it('closes session immediately without calling LLM or sending promos on "No recibir más mensajes"', async () => {
    const { useCase, capturedInputs } = createDeps();
    const session = useCase.getOrCreateMemorySession(
      "sess-optout-1",
      "krakedev_academy",
      "clearminds",
    );
    const prev = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    session.history.push({
      role: "assistant",
      content: "Esta Navidad tenemos un cupón especial de $150",
      createdAt: prev,
    });

    const result = await useCase.execute({
      sessionId: "sess-optout-1",
      message: "No recibir más mensajes",
      broadcastContext: "[Plantilla masiva] Navidad en Clear Minds",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs).toHaveLength(0);
    expect(result.status).toBe("CLOSED");
    expect((result as Record<string, unknown>).optedOut).toBe(true);
    expect(result.replyText).toContain("ya no recibirás más mensajes");
    expect(result.replyText).not.toContain("?");
    expect(useCase.getSessionState("sess-optout-1").status).toBe("CLOSED");

    const followUp = await useCase.execute({
      sessionId: "sess-optout-1",
      message: "Ok",
      provider: "openai",
      model: "gpt-4.1-mini",
    });
    expect(capturedInputs).toHaveLength(0);
    expect(followUp.ignoredByAi).toBe(true);
    expect(followUp.replyText).toBeNull();
  });

  it("does not treat a normal schedule objection as an opt-out request", async () => {
    const { useCase, capturedInputs } = createDeps();

    await useCase.execute({
      sessionId: "sess-obj-1",
      message: "No quiero ese horario del sábado, ¿tienen otro?",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs).toHaveLength(1);
  });

  it('applies sales intent rubric: "está muy caro" -> BAJO, "lo voy a pensar" -> keeps intent + handoff, short replies -> step down', async () => {
    const { useCase } = createDeps();
    const session = useCase.getOrCreateMemorySession(
      "sess-rubric-1",
      "krakedev_academy",
      "clearminds",
    );
    const prev = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    session.history.push({
      role: "assistant",
      content: "El programa cuesta $280.",
      createdAt: prev,
    });
    session.lastIntentLevel = "ALTO";

    const thinkingRes = await useCase.execute({
      sessionId: "sess-rubric-1",
      message: "Lo voy a pensar y te aviso",
      provider: "openai",
      model: "gpt-4.1-mini",
    });
    expect(thinkingRes.intentLevel).toBe("ALTO");
    expect(thinkingRes.handoffRequested).toBe(true);
    expect(thinkingRes.handoffCategory).toBe("SALES_REQUEST");

    const shortRes = await useCase.execute({
      sessionId: "sess-rubric-1",
      message: "Gracias",
      provider: "openai",
      model: "gpt-4.1-mini",
    });
    expect(shortRes.intentLevel).toBe("MEDIO");

    const expensiveRes = await useCase.execute({
      sessionId: "sess-rubric-1",
      message: "Está muy caro para mí",
      provider: "openai",
      model: "gpt-4.1-mini",
    });
    expect(expensiveRes.intentLevel).toBe("BAJO");
  });

  it("keeps RAG enabled and injects AI agents ad instructions (Shopy, Alfred, Fidel) when arriving from a Facebook ad with a generic greeting", async () => {
    const { useCase, capturedInputs } = createDeps();

    await useCase.execute({
      sessionId: "sess-ai-ad-1",
      message: "¡Hola! Quiero más información",
      provider: "openai",
      model: "gpt-4.1-mini",
      adContext: {
        sourceId: "120253106318150693",
        headline: "Automatiza tu empresa con agentes de IA",
        body: "Conoce a Shopy, Alfred y Fidel, nuestros nuevos agentes de IA que llegan para potenciar tu negocio.",
        welcomeText:
          "Te damos la bienvenida. Completa el siguiente formulario para registrarte.",
      },
    });

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].isPureGreetingWithoutContext).toBe(false);
    expect(capturedInputs[0].useRagFirst).toBe(true);
    expect(capturedInputs[0].vectorStoreId).toBe("vs_test_123");
    expect(capturedInputs[0].adSummary).toContain("Shopy, Alfred y Fidel");
    expect(capturedInputs[0].adSummary).not.toContain(
      "Completa el siguiente formulario",
    );

    const sentPrompts: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      sentPrompts.push(body.messages?.[0]?.content || "");
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  respuesta_chat:
                    "¡Hola! Soy Fidel de Clear Minds. Con gusto te cuento sobre Shopy, Alfred y Fidel.",
                  linea_detectada: "ai_assistants_b2b",
                  intencion: "MEDIO",
                  extraccion: [],
                  siguiente_accion: "Preguntar nombre y qué desea automatizar",
                  fuera_de_alcance: false,
                  motivo_escalamiento: null,
                  mcp_tool_calls: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      } as unknown as Response;
    });

    const configService = {
      get: jest.fn((key: string) =>
        key === "OPENAI_API_KEY" ? "test-key" : "",
      ),
    } as unknown as ConfigService<EnvironmentVariables, true>;
    const adapter = new LlmGatewayAdapter(configService);

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: null,
      requiredFields: [],
      incrementalSummary: "",
      adSummary: capturedInputs[0].adSummary,
      isFirstInteraction: true,
      hoursSinceLastMessage: null,
      isPureGreetingWithoutContext: false,
      recentHistory: [],
      userMessage: "¡Hola! Quiero más información",
    });

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: "ai_assistants_b2b",
      requiredFields: [
        "Nombre",
        "Qué necesita automatizar o resolver",
        "Giro de negocio",
      ],
      incrementalSummary: "",
      isFirstInteraction: false,
      hoursSinceLastMessage: 0.02,
      isPureGreetingWithoutContext: false,
      recentHistory: [],
      userMessage: "Hola",
    });

    expect(sentPrompts[0]).toContain(
      "10_Agentes_IA_B2B_Fidel_Shopy_Alfred_V1.0.md",
    );
    expect(sentPrompts[0]).toContain(
      "PROHIBIDO tratar este turno como saludo puro",
    );
    expect(sentPrompts[1]).toContain(
      "PROHIBIDO volver a preguntar en cuál de nuestras áreas",
    );
    expect(sentPrompts[1]).toContain(
      "10_Agentes_IA_B2B_Fidel_Shopy_Alfred_V1.0.md",
    );
  });

  it("includes AI Agents (Shopy, Alfred y Fidel) in bare greeting onboarding prompt and recognizes agent keywords", async () => {
    const { useCase, capturedInputs } = createDeps();

    await useCase.execute({
      sessionId: "sess-shopy-1",
      message: "Hola info de Shopy y Alfred",
      provider: "openai",
      model: "gpt-4.1-mini",
    });

    expect(capturedInputs[0].isPureGreetingWithoutContext).toBe(false);
    expect(capturedInputs[0].useRagFirst).toBe(true);

    const sentPrompts: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      sentPrompts.push(body.messages?.[0]?.content || "");
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  respuesta_chat: "Hola",
                  linea_detectada: "ai_assistants_b2b",
                  intencion: "BAJO",
                  extraccion: [],
                  siguiente_accion: "Preguntar",
                  fuera_de_alcance: false,
                  motivo_escalamiento: null,
                  mcp_tool_calls: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      } as unknown as Response;
    });

    const configService = {
      get: jest.fn((key: string) =>
        key === "OPENAI_API_KEY" ? "test-key" : "",
      ),
    } as unknown as ConfigService<EnvironmentVariables, true>;
    const adapter = new LlmGatewayAdapter(configService);

    await adapter.generateCommercialTurn({
      provider: "openai",
      model: "gpt-4.1-mini",
      systemPrompt: "SYSTEM_BASE",
      activeProductKey: null,
      requiredFields: [],
      incrementalSummary: "",
      isFirstInteraction: true,
      hoursSinceLastMessage: null,
      isPureGreetingWithoutContext: true,
      recentHistory: [],
      userMessage: "Hola",
    });

    expect(sentPrompts[0]).toContain(
      "Agentes de IA para empresas (Shopy, Alfred y Fidel)",
    );
  });

  it('blocks hallucinated URLs (e.g. bit.ly) while preserving official Drive URLs and prompt-authorized URLs', async () => {
    const sentPrompts: string[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      sentPrompts.push(body.messages?.[0]?.content || '');
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  respuesta_chat:
                    'Revisa AWS en https://bit.ly/AWS-Solutions-Architect-CM, el real en https://drive.google.com/file/d/1godC01fw8ztyh0550ZgwwAyYgSKYnRp6/view?usp=sharing y el custom en https://clearminds.ec/promo-oficial.',
                  linea_detectada: 'aws_certifications',
                  intencion: 'MEDIO',
                  extraccion: [],
                  siguiente_accion: 'Enviar temario',
                  fuera_de_alcance: false,
                  motivo_escalamiento: null,
                  mcp_tool_calls: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      } as unknown as Response;
    });

    const configService = {
      get: jest.fn((key: string) => (key === 'OPENAI_API_KEY' ? 'test-key' : '')),
    } as unknown as ConfigService<EnvironmentVariables, true>;
    const adapter = new LlmGatewayAdapter(configService);

    const out = await adapter.generateCommercialTurn({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      systemPrompt: 'SYSTEM_BASE enlace autorizado: https://clearminds.ec/promo-oficial',
      activeProductKey: 'aws_certifications',
      requiredFields: ['Nombre del interesado'],
      incrementalSummary: '',
      isFirstInteraction: false,
      hoursSinceLastMessage: 0.1,
      isPureGreetingWithoutContext: false,
      recentHistory: [],
      userMessage: 'Tienes los pensum de cada uno',
    });

    expect(sentPrompts[0]).toContain('ADVERTENCIA SIN RAG');
    expect(out.replyText).not.toContain('bit.ly');
    expect(out.replyText).toContain('(enlace disponible con un asesor)');
    expect(out.replyText).toContain(
      'https://drive.google.com/file/d/1godC01fw8ztyh0550ZgwwAyYgSKYnRp6/view?usp=sharing',
    );
    expect(out.replyText).toContain('https://clearminds.ec/promo-oficial');
  });
});
