import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { validateEnv } from './config/env.validation';
import { PrismaModule } from './prisma/prisma.module';
import { MailModule } from './mail/mail.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { BranchesModule } from './branches/branches.module';
import { HealthModule } from './health/health.module';
import { CommonModule } from './common/common.module';
import { BranchContextInterceptor } from './branches/branch-context.interceptor';
import { CatalogModule } from './catalog/catalog.module';
import { InventoryModule } from './inventory/inventory.module';
import { OrdersModule } from './orders/orders.module';
import { DiningTablesModule } from './tables/dining-tables.module';
import { PaymentsModule } from './payments/payments.module';
import { CashModule } from './cash/cash.module';
import { PosModule } from './pos/pos.module';
import { MercadoPagoModule } from './mercadopago/mercadopago.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { UploadsModule } from './uploads/uploads.module';
import { OriginGuard } from './common/guards/origin.guard';
import { AnalyticsModule } from './analytics/analytics.module';
import { AttendanceModule } from './attendance/attendance.module';
import { WasteModule } from './waste/waste.module';
import { PublicEventsModule } from './public/public-events.module';
import { PublicModule } from './public/public.module';
import { StorageModule } from './storage/storage.module';
import { BillingModule } from './billing/billing.module';
import { BillingAccessInterceptor } from './billing/billing-access.interceptor';
import { FeaturesModule } from './features/features.module';
import { FeatureAccessInterceptor } from './features/feature-access.interceptor';
import { ImpersonationWritePolicyInterceptor } from './auth/impersonation-write-policy.interceptor';
import { PasswordChangeInterceptor } from './auth/password-change.interceptor';
import { TenantScopeInterceptor } from './auth/tenant-scope.interceptor';
import { FiscalModule } from './fiscal/fiscal.module';
import { MediaModule } from './media/media.module';
import { ReceiptsModule } from './receipts/receipts.module';
import { ImageServiceModule } from './image-service/image-service.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { IntelModule } from './intel/intel.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { PurchasesModule } from './purchases/purchases.module';
import { FinanceModule } from './finance/finance.module';
import { PushModule } from './push/push.module';
import { CustomersModule } from './customers/customers.module';
import { DigitalMenuModule } from './digital-menu/digital-menu.module';
import { LoyaltyModule } from './loyalty/loyalty.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 120,
      },
    ]),
    PrismaModule,
    CommonModule,
    PublicEventsModule,
    MailModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    BranchesModule,
    CatalogModule,
    InventoryModule,
    OrdersModule,
    DiningTablesModule,
    PaymentsModule,
    CashModule,
    PosModule,
    MercadoPagoModule,
    DashboardModule,
    UploadsModule,
    AnalyticsModule,
    AttendanceModule,
    WasteModule,
    PublicModule,
    StorageModule,
    BillingModule,
    FeaturesModule,
    OnboardingModule,
    MediaModule,
    ReceiptsModule,
    ImageServiceModule,
    FiscalModule,
    IntelModule,
    SuppliersModule,
    PurchasesModule,
    FinanceModule,
    PushModule,
    CustomersModule,
    DigitalMenuModule,
    LoyaltyModule,
    HealthModule,
  ],
  controllers: [],
  providers: [
    {
      provide: APP_GUARD,
      useClass: OriginGuard,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: BranchContextInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: BillingAccessInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: FeatureAccessInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: ImpersonationWritePolicyInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: TenantScopeInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: PasswordChangeInterceptor,
    },
  ],
})
export class AppModule {}
