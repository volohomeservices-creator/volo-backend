import {
  User,
  Partners,
  Booking,
  Payment,
  SettlementLedger,
  CommissionWalletTransaction,
  PartnersLocationLog,
  Notification,
  Review,
  PartnersWallet,
  WalletTransaction,
  SettlementBatch,
  PartnersBankAccount,
  AuditLog,
  PlatformSettings,
  AssignmentQueue,
  ServiceCategory,
  ServiceItem,
} from './index';

export interface Database {
  public: {
    Tables: Record<string, { Row: any, Insert: any, Update: any }>;
    Views: Record<string, { Row: any, Insert: any, Update: any }>;
    Functions: Record<string, { Args: any, Returns: any }>;
    Enums: Record<string, any>;
  };
}
