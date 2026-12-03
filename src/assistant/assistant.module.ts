import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { AgentLoop } from './agent/agent-loop';
import { PendingActionsService } from './actions/pending-actions.service';
import { PendingAction, PendingActionSchema } from './actions/schemas/pending-action.schema';
import { ConversationsService } from './conversations/conversations.service';
import {
  AssistantConversation,
  AssistantConversationSchema,
} from './conversations/schemas/conversation.schema';
import { AssistantUsage, AssistantUsageSchema } from './usage/schemas/assistant-usage.schema';
import { UsageService } from './usage/usage.service';
import { AssistantThrottlerGuard } from './guards/assistant-throttler.guard';
import { OpenAiProvider } from './llm/openai.provider';
import { LLM_PROVIDER } from './llm/llm-provider.interface';
import { CreateIssueTool } from './tools/create-issue.tool';
import { GetMyPackagesTool } from './tools/get-my-packages.tool';
import { GetPackageDetailTool } from './tools/get-package-detail.tool';
import { GetMyIssuesTool } from './tools/get-my-issues.tool';
import { GetIssueDetailTool } from './tools/get-issue-detail.tool';
import { GetStoragePricingTool } from './tools/get-storage-pricing.tool';
import { GetPackageFeeTool } from './tools/get-package-fee.tool';
import { GetMyAccountTool } from './tools/get-my-account.tool';
import { ToolRegistry } from './tools/tool-registry';
import { PackagesModule } from '../packages/packages.module';
import { IssuesModule } from '../issues/issues.module';
import { PaymentsModule } from '../payments/payments.module';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AssistantConversation.name, schema: AssistantConversationSchema },
      { name: PendingAction.name, schema: PendingActionSchema },
      { name: AssistantUsage.name, schema: AssistantUsageSchema },
    ]),
    // Tool dùng lại service sẵn có thay vì viết truy vấn mới để giữ nguyên kiểm tra quyền
    PackagesModule,
    IssuesModule,
    PaymentsModule,
    UsersModule,
  ],
  controllers: [AssistantController],
  providers: [
    AssistantService,
    AgentLoop,
    ConversationsService,
    PendingActionsService,
    UsageService,
    AssistantThrottlerGuard,
    ToolRegistry,
    GetMyPackagesTool,
    GetPackageDetailTool,
    CreateIssueTool,
    GetMyIssuesTool,
    GetIssueDetailTool,
    GetStoragePricingTool,
    GetPackageFeeTool,
    GetMyAccountTool,
    // Gắn adapter OpenAI vào token LLM_PROVIDER, đổi nhà cung cấp chỉ cần đổi useClass
    { provide: LLM_PROVIDER, useClass: OpenAiProvider },
  ],
})
export class AssistantModule {}
