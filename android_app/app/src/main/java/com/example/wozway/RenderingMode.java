package com.example.wozway;

public enum RenderingMode {
    EQUIRECTILINEAR(11, "Equirectilinear"),
    DUAL_FISHEYE(20, "Dual Fisheye");

    private final int value;
    private final String displayName;

    RenderingMode(int value, String displayName) {
        this.value = value;
        this.displayName = displayName;
    }

    public int getValue() {
        return value;
    }

    public String getDisplayName() {
        return displayName;
    }

    public static RenderingMode fromValue(int value) {
        for (RenderingMode mode : values()) {
            if (mode.value == value) {
                return mode;
            }
        }
        return EQUIRECTILINEAR; // Default fallback
    }

    @Override
    public String toString() {
        return displayName;
    }
}