# Copilot → Claude Code Proxy 🦞

Proxy que permite usar o **Claude Code** com modelos do **GitHub Copilot** (sem pagar API da Anthropic).

## Como funciona

```
Claude Code → proxy (localhost:4100) → GitHub Copilot API
               (converte Anthropic → OpenAI format)
```

## Setup

### 1. Login no GitHub (uma vez)

```bash
node login.mjs
```

Vai pedir pra abrir uma URL e colar um código. Depois te dá o token.

### 2. Rodar o proxy

```bash
GITHUB_TOKEN=ghu_xxx node proxy.mjs
```

### 3. Configurar o Claude Code

```bash
export ANTHROPIC_BASE_URL=http://localhost:4100
export ANTHROPIC_API_KEY=dummy
claude
```

## Modelos disponíveis

Depende do seu plano GitHub Copilot. Geralmente inclui:
- claude-sonnet-4-5
- claude-opus-4-5
- gpt-4o
- o1, o3-mini

## Notas

- O token do GitHub expira, mas o proxy renova automaticamente
- Precisa de assinatura GitHub Copilot ativa
- Sem dependências externas (Node.js puro)
