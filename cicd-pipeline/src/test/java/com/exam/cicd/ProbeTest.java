package com.exam.cicd;

import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.web.servlet.MockMvc;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * k8s 프로브가 보는 두 엔드포인트의 계약.
 *
 * 고장난 릴리스는 "살아 있지만 준비되지 않은" 상태여야 한다.
 * 만약 liveness 까지 DOWN 이면 kubelet 이 재시작을 반복해 CrashLoopBackOff 로 보이고,
 * 원인(readiness 실패)보다 증상(재시작)이 먼저 눈에 띄어 진단이 어려워진다.
 */
class ProbeTest {

    @Nested
    @SpringBootTest
    @AutoConfigureMockMvc
    class 정상_릴리스 {

        @Autowired
        MockMvc mvc;

        @Test
        void liveness_readiness_모두_UP() throws Exception {
            mvc.perform(get("/actuator/health/liveness"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("UP"));
            mvc.perform(get("/actuator/health/readiness"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("UP"));
        }
    }

    @Nested
    @SpringBootTest(properties = "app.release.broken=true")
    @AutoConfigureMockMvc
    class 고장난_릴리스 {

        @Autowired
        MockMvc mvc;

        @Test
        void liveness_는_UP_readiness_는_503() throws Exception {
            mvc.perform(get("/actuator/health/liveness"))
                    .andExpect(status().isOk());

            // kubelet 은 200~399 만 성공으로 본다. 503 이면 Ready=false
            mvc.perform(get("/actuator/health/readiness"))
                    .andExpect(status().isServiceUnavailable())
                    .andExpect(jsonPath("$.components.releaseCheck.status").value("DOWN"));
        }
    }
}
