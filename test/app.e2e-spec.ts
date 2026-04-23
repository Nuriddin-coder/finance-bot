import { Test } from '@nestjs/testing';
import { AppModule } from './../src/app.module';

describe('AppModule (e2e)', () => {
  beforeAll(() => {
    process.env.TELEGRAM_BOT_TOKEN ??= '000000:TEST';
    process.env.OPENAI_API_KEY ??= 'sk-test';
    process.env.BACKEND_API_URL ??= 'https://example.com';
    process.env.BACKEND_API_TOKEN ??= 'test-token';
  });

  it('compiles without starting Telegram', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    expect(moduleRef).toBeDefined();
    await moduleRef.close();
  });
});
