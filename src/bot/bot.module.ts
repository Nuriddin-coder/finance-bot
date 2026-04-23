import { Module } from '@nestjs/common';
import { BotService } from './bot.service';
import { NlpService } from '../nlp/nlp.service';
import { VoiceService } from '../voice/voice.service';
import { ApiService } from '../api/api.service';

@Module({
  providers: [BotService, NlpService, VoiceService, ApiService],
  exports: [BotService],
})
export class BotModule {}
