package com.exam.cicd;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.web.servlet.MockMvc;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Jenkins Smoke Test 가 의존하는 계약: /api/version 의 imageTag 는 이미지에 박힌 값이어야 한다.
 * Dockerfile 은 ENV APP_RELEASE_IMAGE_TAG 로 넣는다. 여기서는 같은 바인딩을 프로퍼티로 흉내 낸다.
 */
@SpringBootTest(properties = "app.release.image-tag=42-abcdef12")
@AutoConfigureMockMvc
class VersionEndpointTest {

    @Autowired
    MockMvc mvc;

    @Test
    void version_응답에_이미지태그가_실린다() throws Exception {
        mvc.perform(get("/api/version"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.imageTag").value("42-abcdef12"))
                .andExpect(jsonPath("$.pod").exists())
                .andExpect(jsonPath("$.gitCommit").exists());
    }
}
