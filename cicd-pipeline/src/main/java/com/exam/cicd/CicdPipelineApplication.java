package com.exam.cicd;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

@SpringBootApplication
@ConfigurationPropertiesScan
public class CicdPipelineApplication {

    public static void main(String[] args) {
        SpringApplication.run(CicdPipelineApplication.class, args);
    }
}
