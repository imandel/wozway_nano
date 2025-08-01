package com.example.wozway.sensor;

/**
 * Main sensor data model matching server TypeScript interface
 */
public class SensorData {
    private String streamId;
    private long timestamp;           // Client timestamp
    private Long videoTimestamp;      // Video sync timestamp (added by server)
    private LocationData location;
    private IMUData imu;
    private ActivityType activity;
    private Integer confidence;       // Activity confidence 0-100

    public SensorData() {}

    public SensorData(String streamId, long timestamp) {
        this.streamId = streamId;
        this.timestamp = timestamp;
    }

    // Getters and setters
    public String getStreamId() { return streamId; }
    public void setStreamId(String streamId) { this.streamId = streamId; }

    public long getTimestamp() { return timestamp; }
    public void setTimestamp(long timestamp) { this.timestamp = timestamp; }

    public Long getVideoTimestamp() { return videoTimestamp; }
    public void setVideoTimestamp(Long videoTimestamp) { this.videoTimestamp = videoTimestamp; }

    public LocationData getLocation() { return location; }
    public void setLocation(LocationData location) { this.location = location; }

    public IMUData getImu() { return imu; }
    public void setImu(IMUData imu) { this.imu = imu; }

    public ActivityType getActivity() { return activity; }
    public void setActivity(ActivityType activity) { this.activity = activity; }

    public Integer getConfidence() { return confidence; }
    public void setConfidence(Integer confidence) { this.confidence = confidence; }

    @Override
    public String toString() {
        return String.format("SensorData{streamId='%s', timestamp=%d, location=%s, imu=%s, activity=%s, confidence=%d}",
                streamId, timestamp, location, imu, activity, confidence);
    }
}