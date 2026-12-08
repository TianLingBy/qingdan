import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../platform/config.js';
import type { SmsSender } from '../platform/sms/tencent.js';
import { registerServices, resetServices } from '../platform/services/registry.js';
import { registerInternalTradeRoutes } from './internal-trade/routes.js';
import { registerDeveloperRoutes } from './developer/routes.js';
import { internalTradeReferenceServices } from './internal-trade/services/references.js';
import { registerInventoryRoutes } from './inventory/routes.js';
import { inventoryServices } from './inventory/services/ports.js';
import { registerMasterdataRoutes } from './masterdata/routes.js';
import { masterdataServices } from './masterdata/services/ports.js';
import { registerPaymentRoutes } from './payment/routes.js';
import { registerPlatformRoutes } from './platform/routes.js';
import { billingEntitlementService } from './platform/services/entitlement.js';
import { platformServices } from './platform/services/ports.js';
import { registerProcessingRoutes } from './processing/routes.js';
import { processingServices } from './processing/services/references.js';
import { processingSourceOrderServices } from './processing/services/source-orders.js';
import { processingLossAggregateService } from './processing/services/loss-aggregate.js';
import { registerPurchaseRoutes } from './purchase/routes.js';
import { purchaseSourceOrderServices } from './purchase/services/source-orders.js';
import { registerReportRoutes } from './report/index.js';
import { registerSalesRoutes } from './sales/routes.js';
import { salesServices } from './sales/services/receipts-port.js';
import { salesReferenceServices } from './sales/services/references.js';
import { registerSettlementRoutes } from './settlement/routes.js';
import { settlementServices } from './settlement/services/drafts.js';
import { settlementProfitAggregateService } from './settlement/services/profit-aggregate.js';
import { settlementStatusServices } from './settlement/services/status.js';

/**
 * 业务模块挂载登记（D62 / Issue #15）。
 *
 * 这里只列出**已经接线**的模块；`route-boundary.test.ts` 会断言注册表里出现的每个
 * `route.module` 都在此表内，防止新增业务路由被静默漏挂（或又被 platform 接管）。
 */
export const MOUNTED_MODULE_KEYS = [
  'platform',
  'developer',
  'masterdata',
  'inventory',
  'sales',
  'purchase',
  'processing',
  'internal-trade',
  'settlement',
  'payment',
  'report',
] as const;

export interface RegisterModulesOptions {
  /** 健康检查回显的 API 版本。 */
  readonly version: string;
  /** 应用配置（登录验证码 / 会话 TTL / 环境）。 */
  readonly config: AppConfig;
  /** 短信发送器（登录验证码）；测试可注入假实现。 */
  readonly smsSender: SmsSender;
}

/** 依次注册已接线模块；顺序与 `MOUNTED_MODULE_KEYS` 一致。 */
export function registerModules(app: FastifyInstance, options: RegisterModulesOptions): void {
  // D70：模块间调用通道——先清空（测试会重复建 app），再由各模块注册自己的端口实现。
  resetServices();
  registerServices(platformServices);
  registerServices(billingEntitlementService);
  registerServices(inventoryServices);
  registerServices(masterdataServices);
  registerServices(settlementServices);
  // Issue #185 / D43：利润报表所需的「已结算 C 单毛利」聚合端口。
  registerServices({ settlementProfitAggregate: settlementProfitAggregateService });
  registerServices({ processingLossAggregate: processingLossAggregateService });
  registerServices(salesServices);
  // Issue #163 / D70：成本更正判定所需的下游引用聚合端口。
  registerServices(processingServices);
  // D94 ③ / D70：E 单签收按批次反查来源 A / B 单状态。
  registerServices(purchaseSourceOrderServices);
  registerServices(processingSourceOrderServices);
  registerServices(salesReferenceServices);
  registerServices(internalTradeReferenceServices);
  registerServices(settlementStatusServices);

  registerPlatformRoutes(app, {
    version: options.version,
    config: options.config,
    smsSender: options.smsSender,
  });
  registerMasterdataRoutes(app);
  registerDeveloperRoutes(app, options);
  registerInventoryRoutes(app);
  registerSalesRoutes(app);
  registerPurchaseRoutes(app);
  registerProcessingRoutes(app);
  registerInternalTradeRoutes(app);
  registerSettlementRoutes(app);
  registerPaymentRoutes(app);
  registerReportRoutes(app);
}
