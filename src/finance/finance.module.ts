import { Module } from '@nestjs/common';

import { OpenAiCompatibleClient } from '../intel/providers/openai-compatible.client';
import { AiSecretCipher } from './ai-secret-cipher';
import { FinanceController } from './finance.controller';
import { FinanceReceiptService } from './finance-receipt.service';
import { FinanceService } from './finance.service';

@Module({
  controllers: [FinanceController],
  providers: [FinanceService, FinanceReceiptService, OpenAiCompatibleClient, AiSecretCipher],
  exports: [FinanceService],
})
export class FinanceModule {}
