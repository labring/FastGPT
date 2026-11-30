package cn.fastgpt.sdk;

import static org.junit.jupiter.api.Assertions.*;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

@EnabledIfEnvironmentVariable(named = "FASTGPT_LIVE_TEST", matches = "1")
class LiveSmokeTest {
  @Test
  void listsPublicModelsAgainstConfiguredBaseUrl() {
    try (FastGPTClient client = FastGPTClient.create()) {
      var res = client.models().list();
      assertNotNull(res.models());
    }
  }
}
