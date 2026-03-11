import type { AppConfig } from "../../config";

const DEFAULT_FEISHU_API_BASE = "https://open.feishu.cn";
const TOKEN_REFRESH_SKEW_MS = 60_000;
const FEISHU_REQUEST_TIMEOUT_MS = 5_000;

export type TenantAccessTokenRecord = {
  token: string;
  expiresAt: number;
};

export type FeishuTokenResponse = {
  tenant_access_token: string;
  expire: number;
};

export type FeishuMessageSendResponse = {
  message_id: string;
};

export type FeishuTransport = {
  fetchTenantAccessToken(input: {
    appId: string;
    appSecret: string;
  }): Promise<FeishuTokenResponse>;
  sendPrivateTextMessage(input: {
    accessToken: string;
    openId: string;
    text: string;
    requestId: string;
  }): Promise<FeishuMessageSendResponse>;
};

export class FeishuHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload?: unknown,
  ) {
    super(message);
  }
}

export class TenantAccessTokenCache {
  private cachedToken?: TenantAccessTokenRecord;

  constructor(
    private readonly config: Pick<AppConfig, "feishuAppId" | "feishuAppSecret">,
    private readonly transport: FeishuTransport,
    private readonly now: () => number = Date.now,
  ) {}

  async getToken(): Promise<string> {
    if (
      this.cachedToken &&
      this.cachedToken.expiresAt - TOKEN_REFRESH_SKEW_MS > this.now()
    ) {
      return this.cachedToken.token;
    }

    const tokenResponse = await this.transport.fetchTenantAccessToken({
      appId: this.config.feishuAppId,
      appSecret: this.config.feishuAppSecret,
    });

    this.cachedToken = {
      token: tokenResponse.tenant_access_token,
      expiresAt: this.now() + tokenResponse.expire * 1000,
    };

    return this.cachedToken.token;
  }

  invalidate() {
    this.cachedToken = undefined;
  }
}

export class FeishuClient {
  constructor(
    private readonly tokenCache: TenantAccessTokenCache,
    private readonly transport: FeishuTransport,
  ) {}

  async sendPrivateTextMessage(input: {
    openId: string;
    text: string;
    requestId: string;
  }) {
    return this.sendPrivateTextMessageWithRetry(input, false);
  }

  private async sendPrivateTextMessageWithRetry(
    input: {
      openId: string;
      text: string;
      requestId: string;
    },
    hasRetried: boolean,
  ): Promise<FeishuMessageSendResponse> {
    const accessToken = await this.tokenCache.getToken();

    try {
      return await this.transport.sendPrivateTextMessage({
        accessToken,
        openId: input.openId,
        text: input.text,
        requestId: input.requestId,
      });
    } catch (error) {
      if (
        !hasRetried &&
        error instanceof FeishuHttpError &&
        (error.status === 401 || error.status === 403)
      ) {
        this.tokenCache.invalidate();
        return this.sendPrivateTextMessageWithRetry(input, true);
      }

      throw error;
    }
  }
}

export function createFeishuTransport(
  apiBaseUrl = DEFAULT_FEISHU_API_BASE,
  fetchImpl: typeof fetch = fetch,
): FeishuTransport {
  const fetchWithTimeout = async (url: string, init: RequestInit) => {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      FEISHU_REQUEST_TIMEOUT_MS,
    );

    try {
      return await fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      throw new FeishuHttpError(
        error instanceof Error
          ? error.message
          : "Feishu network request failed.",
        503,
      );
    } finally {
      clearTimeout(timeout);
    }
  };

  return {
    async fetchTenantAccessToken(input) {
      const response = await fetchWithTimeout(
        `${apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            app_id: input.appId,
            app_secret: input.appSecret,
          }),
        },
      );

      const payload = (await response.json()) as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
        expire?: number;
      };

      if (!response.ok || payload.code !== 0) {
        throw new FeishuHttpError(
          payload.msg ?? "Failed to fetch tenant access token.",
          response.status,
          payload,
        );
      }

      return {
        tenant_access_token: payload.tenant_access_token ?? "",
        expire: payload.expire ?? 0,
      };
    },

    async sendPrivateTextMessage(input) {
      const response = await fetchWithTimeout(
        `${apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=open_id`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${input.accessToken}`,
            "content-type": "application/json",
            "x-request-id": input.requestId,
          },
          body: JSON.stringify({
            receive_id: input.openId,
            msg_type: "text",
            content: JSON.stringify({ text: input.text }),
          }),
        },
      );

      const payload = (await response.json()) as {
        code?: number;
        msg?: string;
        data?: {
          message_id?: string;
        };
      };

      if (!response.ok || payload.code !== 0) {
        throw new FeishuHttpError(
          payload.msg ?? "Failed to send Feishu message.",
          response.status,
          payload,
        );
      }

      return {
        message_id: payload.data?.message_id ?? "",
      };
    },
  };
}

export function createFeishuClient(config: AppConfig) {
  const transport = createFeishuTransport();
  const tokenCache = new TenantAccessTokenCache(config, transport);

  return new FeishuClient(tokenCache, transport);
}
