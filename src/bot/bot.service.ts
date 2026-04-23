import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Context, Markup, Telegraf } from 'telegraf';
import { ParsedIntent } from '../nlp/nlp.types';
import { NlpService } from '../nlp/nlp.service';
import { VoiceService } from '../voice/voice.service';
import {
  ApiService,
  CategoryDto,
  ApiTransactionType,
  BudgetDto,
  BudgetPeriod,
} from '../api/api.service';

const WELCOME_UZ =
  'Salom! Men sizning moliyaviy yordamchingizman. Xarajat yoki daromadni yozib qoldiring.';
const ERROR_UZ = 'Xatolik yuz berdi, qaytadan urinib ko‘ring';
const BOOT_TS = new Date().toISOString();

interface UserSession {
  /** Draft intent while collecting required fields */
  partial?: ParsedIntent;
  awaiting?:
    | 'amount'
    | 'category'
    | 'category_create'
    | 'budget_type'
    | 'budget_amount'
    | 'budget_period';
  lastTransactionId?: string;
  /** Used for category lookup on edit without an extra GET */
  lastTransactionType?: ApiTransactionType;
  selectedCategoryId?: string;
  creatingCategoryType?: ApiTransactionType;
  categoryCreateMode?: 'transaction' | 'budget';
  budgetDraft?: Partial<{
    amount: number;
    period: BudgetPeriod;
    type: ApiTransactionType;
  }>;
}

type ChatAction =
  | 'typing'
  | 'upload_photo'
  | 'record_video'
  | 'upload_video'
  | 'record_voice'
  | 'upload_voice'
  | 'upload_document'
  | 'choose_sticker'
  | 'find_location'
  | 'record_video_note'
  | 'upload_video_note';

@Injectable()
export class BotService implements OnModuleDestroy {
  private readonly logger = new Logger(BotService.name);
  private readonly bot: Telegraf<Context>;
  private readonly sessions = new Map<number, UserSession>();
  private isPolling = false;

  constructor(
    private readonly config: ConfigService,
    private readonly nlp: NlpService,
    private readonly voice: VoiceService,
    private readonly api: ApiService,
  ) {
    const token = this.config.getOrThrow<string>('TELEGRAM_BOT_TOKEN');
    this.bot = new Telegraf(token);
    this.registerHandlers();
    this.bot.catch((err, ctx) => {
      this.logger.error('Telegraf error', err);
      void ctx.reply(ERROR_UZ).catch(() => undefined);
    });
  }

  async start(): Promise<void> {
    await this.bot.launch();
    this.isPolling = true;
    this.logger.log('Telegram bot polling started');
  }

  onModuleDestroy(): void {
    if (!this.isPolling) {
      return;
    }
    this.bot.stop('SIGTERM');
    this.isPolling = false;
  }

  private registerHandlers(): void {
    this.bot.start(async (ctx) => {
      try {
        if (ctx.from?.id) this.sessions.delete(ctx.from.id);
        await this.showMainMenu(
          ctx,
          `${WELCOME_UZ}\n\nQuyidan bo'limni tanlang 👇`,
        );
      } catch (e) {
        this.logger.error(e);
      }
    });

    this.bot.on('text', async (ctx) => {
      try {
        await this.handleText(ctx);
      } catch (e) {
        this.logger.error(e);
        await ctx.reply(ERROR_UZ);
      }
    });

    this.bot.on('voice', async (ctx) => {
      try {
        await this.handleVoice(ctx);
      } catch (e) {
        this.logger.error(e);
        await ctx.reply(ERROR_UZ);
      }
    });

    this.bot.on('callback_query', async (ctx) => {
      try {
        await this.handleCallback(ctx);
      } catch (e) {
        this.logger.error(e);
        await ctx.reply(ERROR_UZ);
      }
    });
  }

  private getSession(userId: number): UserSession {
    let s = this.sessions.get(userId);
    if (!s) {
      s = {};
      this.sessions.set(userId, s);
    }
    return s;
  }

  private async withLoading<T>(
    ctx: Context,
    action: ChatAction,
    task: () => Promise<T>,
  ): Promise<T> {
    const chatId = ctx.chat?.id;
    if (!chatId) {
      return task();
    }

    const sendAction = () =>
      ctx.telegram.sendChatAction(chatId, action).catch(() => undefined);
    await sendAction();
    const timer = setInterval(() => {
      void sendAction();
    }, 3500);

    try {
      return await task();
    } finally {
      clearInterval(timer);
    }
  }

  private async handleText(ctx: Context): Promise<void> {
    const message = ctx.message;
    const text = message && 'text' in message ? message.text.trim() : '';
    const userId = ctx.from?.id;
    if (!userId) return;

    if (text === '/start') {
      this.sessions.delete(userId);
      await this.showMainMenu(ctx, `${WELCOME_UZ}\n\nBo'limni tanlang 👇`);
      return;
    }

    // Helpful hint if user confuses this bot with another "link account" deployment
    if (text.toLowerCase() === '/help') {
      await ctx.reply(
        'Bu bot JWT (BACKEND_API_TOKEN) orqali backend bilan ishlaydi. Web ilovada telegramId bog‘lash shart emas.',
      );
      return;
    }

    if (text.toLowerCase() === '/diag') {
      const backend = this.config.get<string>('BACKEND_API_URL') ?? 'unknown';
      await ctx.reply(
        [
          'Diagnostika:',
          `PID: ${process.pid}`,
          `Started: ${BOOT_TS}`,
          `Backend: ${backend}`,
          'Izoh: agar eski javoblar chiqsa, boshqa instansiya ishlayotgan bo‘lishi mumkin.',
        ].join('\n'),
      );
      return;
    }

    const session = this.getSession(userId);

    if (await this.tryHandleBudgetCommand(ctx, userId, text, session)) {
      return;
    }

    if (session.awaiting === 'category_create') {
      await this.withLoading(ctx, 'typing', async () => {
        await this.handleCreateCategoryFromText(ctx, userId, text, session);
      });
      return;
    }

    if (session.awaiting === 'budget_amount') {
      const amount = this.parseAmountFromSentence(text);
      if (!amount || amount <= 0) {
        await ctx.reply("❗ Summani to'g'ri kiriting. Masalan: 500000");
        return;
      }
      session.budgetDraft = {
        ...(session.budgetDraft ?? {}),
        amount,
      };
      session.awaiting = 'budget_period';
      await ctx.reply(
        "📆 Davrni kiriting: monthly, weekly yoki yearly",
      );
      return;
    }

    if (session.awaiting === 'budget_type') {
      const parsedType = this.parseBudgetType(text);
      if (!parsedType) {
        await ctx.reply("❗ Budget turi: expense yoki income");
        return;
      }
      session.budgetDraft = {
        ...(session.budgetDraft ?? {}),
        type: parsedType,
      };
      session.awaiting = 'budget_amount';
      await ctx.reply("💰 Budget summasini kiriting. Masalan: 500000");
      return;
    }

    if (session.awaiting === 'budget_period') {
      const period = this.parseBudgetPeriod(text);
      if (!period) {
        await ctx.reply("❗ Davr noto'g'ri. monthly / weekly / yearly yozing.");
        return;
      }
      session.budgetDraft = {
        ...(session.budgetDraft ?? {}),
        period,
      };
      session.awaiting = undefined;
      const draftType = session.budgetDraft.type ?? 'expense';
      await this.promptBudgetCategoryPicker(
        ctx,
        draftType,
        `📌 Budget kategoriya tanlang:\n💰 ${this.formatMoney(session.budgetDraft.amount ?? 0)} so'm\n📆 ${period}`,
      );
      return;
    }

    if (session.awaiting === 'amount') {
      await this.withLoading(ctx, 'typing', async () => {
        const directAmount = this.parseUzbekAmount(text);
        const intent =
          directAmount !== null
            ? this.mergePartial(session, { amount: directAmount })
            : await this.parseIntentSafe(text, session.partial);
        await this.dispatchIntent(ctx, userId, intent, session);
      });
      return;
    }

    if (session.awaiting === 'category') {
      await this.withLoading(ctx, 'typing', async () => {
        const intent = this.mergePartial(session, {
          category: text,
        });
        session.selectedCategoryId = undefined;
        await this.dispatchIntent(ctx, userId, intent, session);
      });
      return;
    }

    await this.withLoading(ctx, 'typing', async () => {
      const intent = await this.parseIntentSafe(text);
      await this.dispatchIntent(ctx, userId, intent, session);
    });
  }

  private async handleVoice(ctx: Context): Promise<void> {
    const userId = ctx.from?.id;
    const message = ctx.message;
    if (!userId || !message || !('voice' in message)) return;

    const voice = message.voice;
    await this.withLoading(ctx, 'record_voice', async () => {
      let transcript = '';
      try {
        transcript = await this.voice.transcribeTelegramVoice(
          ctx.telegram,
          voice.file_id,
          voice.mime_type,
        );
      } catch (e) {
        this.logger.error(`Voice transcription failed: ${this.stringifyError(e)}`);
        await ctx.reply(this.formatVoiceFailureMessage(e));
        return;
      }

      if (!transcript) {
        await ctx.reply('Ovozni tushunmadim, qayta yuboring.');
        return;
      }

      const session = this.getSession(userId);
      const intent = await this.parseIntentSafe(transcript);
      await ctx.reply(`Eshitdim: ${transcript}`);
      await this.dispatchIntent(ctx, userId, intent, session);
    });
  }

  private async parseIntentSafe(
    text: string,
    context?: Partial<ParsedIntent>,
  ): Promise<ParsedIntent> {
    try {
      return await this.nlp.parse(text, context);
    } catch (e) {
      const fallback = this.parseIntentHeuristic(text, context);
      if (fallback) {
        this.logger.warn(
          `NLP fallback ishlatildi. Sabab: ${this.stringifyError(e)}`,
        );
        return fallback;
      }
      // Never fail the user flow due to NLP provider issues.
      return {
        type:
          context?.type === 'income' || context?.type === 'expense'
            ? context.type
            : 'expense',
        amount: this.parseAmountFromSentence(text),
        category: this.parseCategoryHint(text),
        date: this.parseDateHint(text),
        note: text.trim() || null,
      };
    }
  }

  private parseIntentHeuristic(
    text: string,
    context?: Partial<ParsedIntent>,
  ): ParsedIntent | null {
    const t = text.toLowerCase().trim();
    const amount = this.parseAmountFromSentence(t);
    const date = this.parseDateHint(t);
    const type = this.parseTypeHint(t, context?.type);
    const category = this.parseCategoryHint(t);

    if (!amount && !category && !date) {
      return null;
    }

    return {
      type,
      amount,
      category,
      date,
      note: null,
    };
  }

  private parseTypeHint(
    text: string,
    current?: ParsedIntent['type'],
  ): ParsedIntent['type'] {
    const incomeHints = [
      'daromad',
      'oldim',
      'ishlab topdim',
      'kirim',
      'tushdi',
      'maosh',
      'ish haqi',
    ];
    const expenseHints = [
      'xarajat',
      'ishlatdim',
      'to‘ladim',
      "to'ladim",
      'sarfladim',
      'chiqim',
      'sotib oldim',
      'magazin',
      'ovqat',
      'yo‘l',
      "yo'l",
    ];
    if (incomeHints.some((h) => text.includes(h))) return 'income';
    if (expenseHints.some((h) => text.includes(h))) return 'expense';
    if (current === 'income' || current === 'expense') return current;
    return 'expense';
  }

  private parseCategoryHint(text: string): string | null {
    const map: Array<{ keys: string[]; value: string }> = [
      { keys: ['magazin', "do'kon", 'market'], value: 'shopping' },
      { keys: ['ovqat', 'taom', 'kafe', 'restoran'], value: 'food' },
      { keys: ['taxi', "yo'l", 'yo‘lkira', 'transport'], value: 'transport' },
      { keys: ['ijara', 'kvartira'], value: 'rent' },
      { keys: ['internet', 'aloqa', 'telefon'], value: 'utilities' },
      { keys: ['maosh', 'ish haqi'], value: 'salary' },
    ];
    for (const entry of map) {
      if (entry.keys.some((k) => text.includes(k))) {
        return entry.value;
      }
    }
    return null;
  }

  private parseDateHint(text: string): string | null {
    if (text.includes('bugun')) return 'today';
    if (text.includes('kecha')) return 'yesterday';
    if (text.includes('shu hafta') || text.includes('bu hafta')) return 'week';
    if (text.includes('shu oy') || text.includes('bu oy')) return 'month';
    if (text.includes('shu yil') || text.includes('bu yil')) return 'year';
    return null;
  }

  private parseAmountFromSentence(text: string): number | null {
    const compact = text.replace(/\s+/g, ' ').trim();

    const mln = compact.match(/(\d+(?:[.,]\d+)?)\s*(mln|million)/);
    if (mln) {
      return Math.round(Number(mln[1].replace(',', '.')) * 1_000_000);
    }

    const ming = compact.match(/(\d+(?:[.,]\d+)?)\s*ming/);
    if (ming) {
      return Math.round(Number(ming[1].replace(',', '.')) * 1000);
    }

    const plain = compact.match(/\b\d+(?:[.,]\d+)?\b/);
    if (plain) {
      return Math.round(Number(plain[0].replace(',', '.')));
    }

    return null;
  }

  private stringifyError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  private formatVoiceFailureMessage(error: unknown): string {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const code = (error.response?.data as { code?: string } | undefined)?.code;
      const msg = String(
        (error.response?.data as { message?: string } | undefined)?.message ?? '',
      );
      if (status === 429 || code === 'insufficient_quota' || msg.includes('quota')) {
        return "🎙️ Voice vaqtincha ishlamayapti: transkripsiya limiti tugagan (OpenAI quota).\n\nIltimos billing/quota ni yangilang yoki hozircha shu gapni matn qilib yuboring.";
      }
      if (status === 401) {
        return "🎙️ Voice uchun API kalit noto'g'ri yoki yaroqsiz. Admin `.env` dagi `OPENAI_API_KEY` ni tekshirsin.";
      }
      if (status && status >= 500) {
        return '🎙️ Voice xizmati vaqtincha band (server xatosi). Bir ozdan keyin qayta yuboring.';
      }
    }
    return "🎙️ Ovozli xabarni o'qishda muammo bo'ldi. Hozircha shu gapni matn ko'rinishida yuboring.";
  }

  private async promptCategoryPicker(
    ctx: Context,
    type: ApiTransactionType,
    title: string,
  ): Promise<void> {
    const categories = await this.api.listCategories(type);
    const rows = categories.slice(0, 12).map((c) => [
      Markup.button.callback(c.name, `pickcat:${type}:${c.id}`),
    ]);
    rows.push([Markup.button.callback("➕ Yangi kategoriya qo'shish", `newcat:${type}`)]);
    await ctx.reply(
      `${title}${categories.length ? '' : "\nHozircha kategoriya yo'q."}`,
      Markup.inlineKeyboard(rows),
    );
  }

  private async handleCallback(ctx: Context): Promise<void> {
    const fromId = ctx.from?.id;
    const cb = ctx.callbackQuery;
    if (!fromId || !cb || !('data' in cb)) return;
    const data = cb.data;
    const session = this.getSession(fromId);
    await ctx.answerCbQuery().catch(() => undefined);

    if (data === 'menu:main') {
      await this.showMainMenu(ctx, "Asosiy menyu 👇");
      return;
    }

    if (data === 'menu:expenses') {
      await ctx.reply(
        "💸 Xarajatlar bo'limi",
        Markup.inlineKeyboard([
          [Markup.button.callback("➕ Xarajat qo'shish", 'expense:add')],
          [Markup.button.callback("📄 Xarajatlar ma'lumoti", 'expense:info')],
          [Markup.button.callback('⬅️ Orqaga', 'menu:main')],
        ]),
      );
      return;
    }

    if (data === 'menu:budgets') {
      await ctx.reply(
        "📊 Budget bo'limi",
        Markup.inlineKeyboard([
          [Markup.button.callback("➕ Budget qo'shish", 'budget:add')],
          [Markup.button.callback("📄 Budgetlar ma'lumoti", 'budget:info')],
          [Markup.button.callback('⬅️ Orqaga', 'menu:main')],
        ]),
      );
      return;
    }

    if (data === 'expense:add') {
      await ctx.reply(
        "✍️ Xarajatni matn yoki voice bilan yozing.\nMisol: Bugun ovqatga 120 ming ishlatdim",
      );
      return;
    }

    if (data === 'expense:info') {
      await this.withLoading(ctx, 'typing', async () => {
        const txs = await this.api.listTransactions();
        const expenses = txs.filter((t) => t.type === 'expense').slice(0, 10);
        await ctx.reply(this.formatExpenseCompact(expenses));
      });
      return;
    }

    if (data === 'budget:add') {
      session.budgetDraft = {};
      session.awaiting = 'budget_type';
      await ctx.reply(
        "📌 Budget turini tanlang:",
        Markup.inlineKeyboard([
          [
            Markup.button.callback("💸 Xarajat (expense)", 'budgettype:expense'),
            Markup.button.callback('💰 Daromad (income)', 'budgettype:income'),
          ],
          [Markup.button.callback('⬅️ Orqaga', 'menu:budgets')],
        ]),
      );
      return;
    }

    if (data === 'budget:info') {
      await this.withLoading(ctx, 'typing', async () => {
        const budgets = await this.api.listBudgets();
        await ctx.reply(this.formatBudgetList(budgets));
      });
      return;
    }

    if (data.startsWith('budgettype:')) {
      const [, t] = data.split(':');
      session.budgetDraft = {
        ...(session.budgetDraft ?? {}),
        type: t === 'income' ? 'income' : 'expense',
      };
      session.awaiting = 'budget_amount';
      await ctx.reply("💰 Budget summasini kiriting. Masalan: 500000");
      return;
    }

    if (data.startsWith('pickcat:')) {
      const [, type, categoryId] = data.split(':');
      session.selectedCategoryId = categoryId;
      session.lastTransactionType = type === 'income' ? 'income' : 'expense';
      session.awaiting = undefined;
      if (!session.partial) {
        await ctx.reply("✅ Tanlandi. Endi summani yozing (masalan: 120 ming).");
        session.awaiting = 'amount';
        return;
      }
      const intent: ParsedIntent = {
        ...session.partial,
        type: session.partial.type ?? 'expense',
        category: session.partial.category ?? 'Tanlangan kategoriya',
      };
      await this.handleIncomeExpense(ctx, fromId, intent, session);
      return;
    }

    if (data.startsWith('newcat:')) {
      const [, type] = data.split(':');
      session.creatingCategoryType = type === 'income' ? 'income' : 'expense';
      session.categoryCreateMode = 'transaction';
      session.awaiting = 'category_create';
      await ctx.reply("Yangi kategoriya nomini yozing (masalan: Sog'liq).");
      return;
    }

    if (data.startsWith('pickbudgetcat:')) {
      const [, type, categoryId] = data.split(':');
      const draft = session.budgetDraft;
      if (!draft || !draft.amount || !draft.period) {
        await ctx.reply("Avval budget buyrug'ini kiriting: /budget add ...");
        return;
      }
      const budget = await this.api.createBudget({
        categoryId,
        amount: draft.amount,
        period: draft.period,
      });
      session.budgetDraft = undefined;
      session.lastTransactionType = type === 'income' ? 'income' : 'expense';
      await ctx.reply(this.formatBudgetCreated(budget));
      return;
    }

    if (data.startsWith('newbudgetcat:')) {
      const [, type] = data.split(':');
      session.creatingCategoryType = type === 'income' ? 'income' : 'expense';
      session.categoryCreateMode = 'budget';
      session.awaiting = 'category_create';
      await ctx.reply("Yangi budget kategoriya nomini yozing (masalan: Ta'lim).");
      return;
    }
  }

  private async handleCreateCategoryFromText(
    ctx: Context,
    userId: number,
    name: string,
    session: UserSession,
  ): Promise<void> {
    const categoryType = session.creatingCategoryType ?? 'expense';
    const mode = session.categoryCreateMode ?? 'transaction';
    const created = await this.api.createCategory({
      name: name.trim(),
      type: categoryType,
    });
    session.selectedCategoryId = created.id;
    session.awaiting = undefined;
    session.creatingCategoryType = undefined;
    session.categoryCreateMode = undefined;

    if (
      mode === 'budget' &&
      session.budgetDraft &&
      session.budgetDraft.amount &&
      session.budgetDraft.period
    ) {
      const budget = await this.api.createBudget({
        categoryId: created.id,
        amount: session.budgetDraft.amount,
        period: session.budgetDraft.period,
      });
      session.budgetDraft = undefined;
      await ctx.reply(this.formatBudgetCreated(budget));
      return;
    }

    if (!session.partial) {
      await ctx.reply(`✅ Kategoriya yaratildi: ${created.name}`);
      return;
    }

    const intent: ParsedIntent = {
      ...session.partial,
      type: session.partial.type ?? (categoryType === 'income' ? 'income' : 'expense'),
      category: created.name,
    };
    await this.handleIncomeExpense(ctx, userId, intent, session);
  }

  private async tryHandleBudgetCommand(
    ctx: Context,
    _userId: number,
    text: string,
    session: UserSession,
  ): Promise<boolean> {
    const t = text.trim().toLowerCase();
    if (!t.startsWith('/budget') && !t.startsWith('budget ')) {
      return false;
    }

    const raw = text.trim().replace(/^\/?budget\s*/i, '');
    if (!raw || raw === 'help') {
      await ctx.reply(
        [
          '📊 Budget buyruqlari:',
          '/budget list',
          '/budget add <summa> <monthly|weekly|yearly> <expense|income>',
          '/budget delete <budgetId>',
          '',
          'Misol: /budget add 500000 monthly expense',
        ].join('\n'),
      );
      return true;
    }

    const parts = raw.split(/\s+/);
    const action = parts[0]?.toLowerCase();

    if (action === 'list') {
      await this.withLoading(ctx, 'typing', async () => {
        const budgets = await this.api.listBudgets();
        await ctx.reply(this.formatBudgetList(budgets));
      });
      return true;
    }

    if (action === 'delete') {
      const budgetId = parts[1];
      if (!budgetId) {
        await ctx.reply("❗ Budget ID kiriting. Misol: /budget delete <id>");
        return true;
      }
      await this.withLoading(ctx, 'typing', async () => {
        await this.api.deleteBudget(budgetId);
        await ctx.reply('🗑️ Budget o‘chirildi.');
      });
      return true;
    }

    if (action === 'add') {
      const amount = this.parseUzbekAmount(parts[1] ?? '');
      const period = this.parseBudgetPeriod(parts[2]);
      const type = this.parseBudgetType(parts[3]);
      if (!amount || !period) {
        await ctx.reply(
          "❗ Format: /budget add <summa> <monthly|weekly|yearly> <expense|income>",
        );
        return true;
      }
      session.budgetDraft = {
        amount,
        period,
        type: type ?? 'expense',
      };
      const draftType = session.budgetDraft.type ?? 'expense';
      await this.promptBudgetCategoryPicker(
        ctx,
        draftType,
        `📌 Budget uchun kategoriya tanlang:\nSumma: ${this.formatMoney(amount)} so'm\nDavr: ${period}`,
      );
      return true;
    }

    return false;
  }

  private parseBudgetPeriod(value?: string): BudgetPeriod | null {
    const v = (value ?? '').toLowerCase();
    if (v === 'weekly' || v === 'haftalik') return 'weekly';
    if (v === 'yearly' || v === 'yillik') return 'yearly';
    if (v === 'monthly' || v === 'oylik' || v === 'month') return 'monthly';
    return null;
  }

  private parseBudgetType(value?: string): ApiTransactionType | null {
    const v = (value ?? '').toLowerCase();
    if (v === 'income' || v === 'daromad') return 'income';
    if (v === 'expense' || v === 'xarajat') return 'expense';
    return null;
  }

  private async promptBudgetCategoryPicker(
    ctx: Context,
    type: ApiTransactionType,
    title: string,
  ): Promise<void> {
    const categories = await this.api.listCategories(type);
    const rows = categories.slice(0, 12).map((c) => [
      Markup.button.callback(c.name, `pickbudgetcat:${type}:${c.id}`),
    ]);
    rows.push([
      Markup.button.callback("➕ Yangi kategoriya qo'shish", `newbudgetcat:${type}`),
    ]);
    await ctx.reply(title, Markup.inlineKeyboard(rows));
  }

  private formatBudgetCreated(budget: BudgetDto): string {
    return [
      '✅ Budget saqlandi',
      `📁 ${budget.categoryName ?? budget.categoryId}`,
      `💰 ${this.formatMoney(budget.amount)} so'm`,
      `📆 ${budget.period}`,
      `🆔 ${budget.id}`,
    ].join('\n');
  }

  private formatBudgetList(budgets: BudgetDto[]): string {
    if (!budgets.length) {
      return "📭 Budgetlar yo'q. Qo'shish: /budget add 500000 monthly expense";
    }
    return [
      '📊 Budgetlar:',
      ...budgets.slice(0, 20).map(
        (b, i) =>
          `${i + 1}) ${b.categoryName ?? b.categoryId} — ${this.formatMoney(b.amount)} so'm (${b.period}) [${b.id}]`,
      ),
    ].join('\n');
  }

  private async showMainMenu(ctx: Context, text: string): Promise<void> {
    await ctx.reply(
      text,
      Markup.inlineKeyboard([
        [Markup.button.callback('💸 Expenses', 'menu:expenses')],
        [Markup.button.callback('📊 Budget', 'menu:budgets')],
      ]),
    );
  }

  private formatExpenseCompact(
    rows: Array<{
      amount: number;
      categoryName: string;
      date: string;
      note?: string | null;
    }>,
  ): string {
    if (!rows.length) {
      return "📭 Hozircha xarajatlar yo'q.";
    }
    const iconOf = (name: string): string => {
      const n = name.toLowerCase();
      if (n.includes('ovqat') || n.includes('food')) return '🍽️';
      if (n.includes('transport') || n.includes("yo'l") || n.includes('taxi'))
        return '🚕';
      if (n.includes('ijara') || n.includes('rent')) return '🏠';
      if (n.includes('marketing')) return '📣';
      if (n.includes('soliq')) return '🧾';
      return '💳';
    };

    return [
      "📄 So'nggi xarajatlar:",
      ...rows.map((r) => {
        const d = new Date(r.date);
        const day = Number.isNaN(d.getTime())
          ? r.date
          : d.toLocaleDateString('uz-UZ');
        return `${iconOf(r.categoryName)} ${this.formatMoney(r.amount)} so'm · ${r.categoryName} · ${day}`;
      }),
    ].join('\n');
  }

  private mergePartial(
    session: UserSession,
    patch: Partial<ParsedIntent>,
  ): ParsedIntent {
    const base: ParsedIntent = {
      type: session.partial?.type ?? 'expense',
      amount: session.partial?.amount ?? null,
      category: session.partial?.category ?? null,
      date: session.partial?.date ?? null,
      note: session.partial?.note ?? null,
      ...patch,
    };

    if (session.partial?.type) {
      base.type = session.partial.type;
    }

    session.awaiting = undefined;
    return base;
  }

  private async dispatchIntent(
    ctx: Context,
    userId: number,
    intent: ParsedIntent,
    session: UserSession,
  ): Promise<void> {
    switch (intent.type) {
      case 'report':
      case 'query':
        await this.handleReport(ctx, intent);
        return;
      case 'delete':
        await this.handleDelete(ctx, userId, session);
        return;
      case 'edit':
        await this.handleEdit(ctx, userId, intent, session);
        return;
      case 'income':
      case 'expense':
        await this.handleIncomeExpense(ctx, userId, intent, session);
        return;
      default:
        await ctx.reply('Buyruqni tushunmadim.');
    }
  }

  private async handleIncomeExpense(
    ctx: Context,
    _userId: number,
    intent: ParsedIntent,
    session: UserSession,
  ): Promise<void> {
    session.awaiting = undefined;

    const merged: ParsedIntent = {
      ...intent,
      amount: intent.amount ?? session.partial?.amount ?? null,
      category: intent.category ?? session.partial?.category ?? null,
      date: intent.date ?? session.partial?.date ?? null,
      note: intent.note ?? session.partial?.note ?? null,
      type: intent.type,
    };

    if (!merged.amount) {
      session.partial = merged;
      session.awaiting = 'amount';
      await ctx.reply('💸 Summani kiriting');
      return;
    }

    if (!merged.category && !session.selectedCategoryId) {
      session.partial = merged;
      session.awaiting = 'category';
      await this.promptCategoryPicker(
        ctx,
        merged.type === 'income' ? 'income' : 'expense',
        '🗂️ Kategoriyani tanlang:',
      );
      return;
    }

    const apiType: ApiTransactionType =
      merged.type === 'income' ? 'income' : 'expense';
    let categories: CategoryDto[] = [];
    try {
      categories = await this.api.listCategories(apiType);
    } catch (e) {
      this.api.logAxiosError(e);
      await ctx.reply(ERROR_UZ);
      return;
    }

    const categoryId =
      session.selectedCategoryId ??
      (merged.category ? this.resolveCategoryId(categories, merged.category) : null);
    if (!categoryId) {
      await this.promptCategoryPicker(
        ctx,
        apiType,
        "Kategoriya topilmadi. Quyidagilardan tanlang yoki yangisini qo'shing:",
      );
      session.partial = merged;
      session.awaiting = 'category';
      return;
    }

    const dateIso = this.resolveDateIso(merged.date);

    try {
      const created = await this.api.createTransaction({
        amount: merged.amount,
        type: apiType,
        categoryId,
        date: dateIso,
        note: merged.note,
      });
      session.lastTransactionId = created.id;
      session.lastTransactionType = apiType;
      session.partial = undefined;
      session.awaiting = undefined;
      session.selectedCategoryId = undefined;
      await ctx.reply(this.formatSuccess(created, merged));
    } catch (e) {
      this.api.logAxiosError(e);
      await ctx.reply(ERROR_UZ);
    }
  }

  private async handleReport(
    ctx: Context,
    intent: ParsedIntent,
  ): Promise<void> {
    const period = this.mapPeriod(intent.date ?? intent.note);
    try {
      const overview = await this.api.getAnalyticsOverview({ period });
      await ctx.reply(this.formatAnalyticsOverview(overview, period));
    } catch (e) {
      this.api.logAxiosError(e);
      await ctx.reply(ERROR_UZ);
    }
  }

  private async handleDelete(
    ctx: Context,
    _userId: number,
    session: UserSession,
  ): Promise<void> {
    const id = session.lastTransactionId;
    if (!id) {
      await ctx.reply('O‘chirish uchun avval tranzaksiya yo‘q.');
      return;
    }
    try {
      await this.api.deleteTransaction(id);
      session.lastTransactionId = undefined;
      await ctx.reply('Oxirgi tranzaksiya o‘chirildi.');
    } catch (e) {
      this.api.logAxiosError(e);
      await ctx.reply(ERROR_UZ);
    }
  }

  private async handleEdit(
    ctx: Context,
    _userId: number,
    intent: ParsedIntent,
    session: UserSession,
  ): Promise<void> {
    const id = session.lastTransactionId;
    if (!id) {
      await ctx.reply('Tahrirlash uchun avval tranzaksiya yo‘q.');
      return;
    }

    const payload: {
      amount?: number;
      categoryId?: string;
      date?: string;
      note?: string | null;
    } = {};

    if (intent.amount !== null && intent.amount !== undefined) {
      payload.amount = intent.amount;
    }

    if (intent.category) {
      try {
        const txType = session.lastTransactionType ?? 'expense';
        const categories = await this.api.listCategories(txType);
        const categoryId = this.resolveCategoryId(categories, intent.category);
        if (!categoryId) {
          await ctx.reply('Kategoriya topilmadi.');
          return;
        }
        payload.categoryId = categoryId;
      } catch (e) {
        this.api.logAxiosError(e);
        await ctx.reply(ERROR_UZ);
        return;
      }
    }

    if (intent.date) {
      payload.date = this.resolveDateIso(intent.date);
    }

    if (intent.note !== undefined) {
      payload.note = intent.note;
    }

    if (Object.keys(payload).length === 0) {
      await ctx.reply('Nimani o‘zgartirishni ayting (summa yoki kategoriya).');
      return;
    }

    try {
      const updated = await this.api.updateTransaction(id, payload);
      session.lastTransactionId = updated.id;
      await ctx.reply(
        `✅ Tranzaksiya yangilandi: ${this.formatMoney(updated.amount)} so'm`,
      );
    } catch (e) {
      this.api.logAxiosError(e);
      await ctx.reply(ERROR_UZ);
    }
  }

  private mapPeriod(
    hint: string | null | undefined,
  ): 'today' | 'week' | 'month' | 'year' | undefined {
    if (!hint) return 'week';
    const h = hint.toLowerCase();
    if (h === 'today' || h === 'bugun') return 'today';
    if (h === 'week' || h.includes('hafta')) return 'week';
    if (h === 'month' || h.includes('oy')) return 'month';
    if (h === 'year' || h.includes('yil')) return 'year';
    return 'week';
  }

  private resolveCategoryId(
    categories: CategoryDto[],
    name: string,
  ): string | null {
    const target = name.toLowerCase().trim();
    const exact = categories.find((c) => c.name.toLowerCase() === target);
    if (exact) return exact.id;

    const partial = categories.find(
      (c) =>
        c.name.toLowerCase().includes(target) ||
        target.includes(c.name.toLowerCase()),
    );
    if (partial) return partial.id;

    const slugish = target.replace(/[^a-z0-9]+/g, '');
    const fuzzy = categories.find((c) => {
      const compact = c.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
      return compact.includes(slugish) || slugish.includes(compact);
    });
    return fuzzy?.id ?? null;
  }

  /**
   * Parses common Uzbek spoken amounts like "200 ming" or plain digits.
   */
  private parseUzbekAmount(text: string): number | null {
    const normalized = text.toLowerCase().replace(/,/g, '.').trim();

    const mingMatch = normalized.match(/^(\d+(?:\.\d+)?)\s*ming$/);
    if (mingMatch) {
      return Math.round(Number(mingMatch[1]) * 1000);
    }

    const mlnMatch = normalized.match(/^(\d+(?:\.\d+)?)\s*(mln|million)$/);
    if (mlnMatch) {
      return Math.round(Number(mlnMatch[1]) * 1_000_000);
    }

    if (/^\d+(?:\.\d+)?$/.test(normalized)) {
      return Math.round(Number(normalized));
    }

    return null;
  }

  private resolveDateIso(hint: string | null | undefined): string | undefined {
    if (!hint) {
      return this.middayIso(new Date());
    }

    const h = hint.trim().toLowerCase();
    const tz = 'Asia/Tashkent';
    const today = new Date();

    if (h === 'today' || h === 'bugun') {
      return this.middayIso(today, tz);
    }

    if (h === 'yesterday' || h === 'kecha') {
      const d = new Date(today);
      d.setDate(d.getDate() - 1);
      return this.middayIso(d, tz);
    }

    if (!Number.isNaN(Date.parse(hint))) {
      return new Date(hint).toISOString();
    }

    return this.middayIso(today, tz);
  }

  private middayIso(date: Date, timeZone = 'Asia/Tashkent'): string {
    const ymd = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
    return `${ymd}T12:00:00.000Z`;
  }

  private formatMoney(value: number): string {
    return new Intl.NumberFormat('uz-UZ').format(value);
  }

  private formatSuccess(
    tx: { amount: number; categoryName?: string },
    merged: ParsedIntent,
  ): string {
    const category = tx.categoryName ?? merged.category ?? '';
    const kind = merged.type === 'income' ? 'daromad' : 'xarajat';
    return `✅ ${this.formatMoney(tx.amount)} so'm\n📁 ${category}\n🧾 ${kind} sifatida saqlandi`;
  }

  private formatAnalyticsOverview(
    overview: {
      current: {
        income: number;
        expense: number;
        net: number;
        count: number;
      };
    },
    period?: string,
  ): string {
    const label =
      period === 'week'
        ? 'shu hafta'
        : period === 'month'
          ? 'shu oy'
          : period === 'today'
            ? 'bugun'
            : period === 'year'
              ? 'shu yil'
              : 'tanlangan davr';
    const c = overview.current;
    return [
      `${label} bo‘yicha:`,
      `Daromad: ${this.formatMoney(c.income)} so'm`,
      `Xarajat: ${this.formatMoney(c.expense)} so'm`,
      `Sof foyda: ${this.formatMoney(c.net)} so'm`,
      `Tranzaksiyalar: ${c.count}`,
    ].join('\n');
  }
}
