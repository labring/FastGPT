package cn.fastgpt.sdk;

/**
 * Version constants for the official FastGPT Java SDK.
 */
public final class FastGPTVersion {
  /** Semantic version of the FastGPT Java SDK. */
  public static final String VERSION = "0.2.0-beta.1";

  /** Client identification header value sent on outbound requests. */
  public static final String CLIENT_HEADER_VALUE = "fastgpt-java-sdk/" + VERSION;

  private FastGPTVersion() {}
}
