package com.exam.lockmvcc.lab;

import java.sql.Array;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** ResultSet → List&lt;Map&gt; 변환과 콘솔 표 출력. */
public final class Rows {

    private Rows() {
    }

    static List<Map<String, Object>> read(ResultSet rs) throws SQLException {
        ResultSetMetaData md = rs.getMetaData();
        int columns = md.getColumnCount();
        List<Map<String, Object>> rows = new ArrayList<>();
        while (rs.next()) {
            Map<String, Object> row = new LinkedHashMap<>();
            for (int i = 1; i <= columns; i++) {
                Object value = rs.getObject(i);
                if (value instanceof Array array) {
                    value = Arrays.asList((Object[]) array.getArray());
                }
                row.put(md.getColumnLabel(i).toLowerCase(Locale.ROOT), value);
            }
            rows.add(row);
        }
        return rows;
    }

    public static Object scalar(List<Map<String, Object>> rows) {
        if (rows.isEmpty()) {
            return null;
        }
        return rows.get(0).values().iterator().next();
    }

    public static long number(List<Map<String, Object>> rows) {
        Object v = scalar(rows);
        if (v instanceof Number n) {
            return n.longValue();
        }
        if (v instanceof Boolean b) {
            return b ? 1 : 0;
        }
        return Long.parseLong(String.valueOf(v));
    }

    public static void print(String title, List<Map<String, Object>> rows) {
        System.out.println();
        System.out.println("┌─ " + title);
        System.out.print(format(rows));
        System.out.println("└─");
    }

    public static String format(List<Map<String, Object>> rows) {
        if (rows.isEmpty()) {
            return "│ (없음)\n";
        }
        List<String> headers = new ArrayList<>(rows.get(0).keySet());
        int[] width = new int[headers.size()];
        for (int i = 0; i < headers.size(); i++) {
            width[i] = headers.get(i).length();
            for (Map<String, Object> row : rows) {
                width[i] = Math.max(width[i], String.valueOf(row.get(headers.get(i))).length());
            }
        }
        StringBuilder sb = new StringBuilder();
        appendLine(sb, headers, width);
        for (Map<String, Object> row : rows) {
            List<String> cells = new ArrayList<>();
            headers.forEach(h -> cells.add(String.valueOf(row.get(h))));
            appendLine(sb, cells, width);
        }
        return sb.toString();
    }

    private static void appendLine(StringBuilder sb, List<String> cells, int[] width) {
        sb.append("│ ");
        for (int i = 0; i < cells.size(); i++) {
            sb.append(String.format("%-" + width[i] + "s", cells.get(i)));
            sb.append(i == cells.size() - 1 ? "" : " │ ");
        }
        sb.append('\n');
    }
}
