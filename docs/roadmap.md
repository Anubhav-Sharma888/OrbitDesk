# WorkEnvoy — Future Product Roadmap

This document records the architectural and commercialization roadmap for future phases of WorkEnvoy. 
These items are preserved for reference following successful completion of the personal v1 milestone.
**Constraint:** Do not implement or begin migration during the active personal assistant development phase. Maintain all existing security, zero-cost, and private single-tenant boundaries.

---

## 1. Multi-User & Multi-Tenant Evolution

- **Public Multi-User WorkEnvoy:** Transition from single-owner personal deployment to a secure multi-user web and mobile application.
- **Simplified OAuth Onboarding:** Replace manual Google Cloud Console OAuth client provisioning and redirect URI entry with a streamlined, verified multi-tenant OAuth flow.
- **Multi-Tenant Scalable Backend & Database:** Migrate from Google Apps Script and user-owned Sheets storage to an isolated, multi-tenant database (e.g. PostgreSQL with row-level security or dedicated tenant schemas) with scalable stateless API services.

---

## 2. Model Context Protocol (MCP) Integration

- **MCP Client for External Application Integrations:** Enable WorkEnvoy to consume MCP tools and resources from productivity platforms (e.g. Notion, Linear, Slack, Canvas, Jira) to synthesize context across personal and academic work.
- **WorkEnvoy MCP Server for External AI Assistants:** Expose an authenticated, least-privilege MCP server allowing authorized external AI assistants (such as Claude Desktop, Gemini CLI, or custom local agents) to query WorkEnvoy tasks, agenda, reminders, and draft approvals safely.

---

## 3. Tiered AI Architecture & Sustainable Economics

- **Free Rule-Based Core:** Retain 100% of the deterministic, rule-based triage, calendar routing, reminder schedules, and conflict reconciliation permanently free without requiring AI.
- **Privacy-Compatible BYOK AI:** Allow users to provide their own API keys (BYOK - Bring Your Own Key) for Google Gemini, Anthropic Claude, or OpenAI. Direct client-to-provider or encrypted gateway routing ensuring user privacy and zero developer inference cost.
- **Paid Managed AI with Model Routing:** Offer an optional managed AI tier with intelligent model routing (e.g., lightweight models for triage extraction, reasoning models for complex schedule synthesis) with strict token usage limits and quota management.
- **Student Benefits & Startup Credits:** Leverage Google Cloud for Startups credits, student-tier developer allowances, and low-cost serverless infrastructure to sustain operations at minimal margin.
- **UPI-Based Subscription Payments:** Integrate localized Indian payment gateways (e.g. Razorpay / Cashfree) supporting recurring UPI autopay and card payments for seamless student and professional subscriptions in India.
