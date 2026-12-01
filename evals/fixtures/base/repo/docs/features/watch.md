# Apple Watch app — what it does (internal product notes)

Owner: product. Source of truth for public copy about the Watch app.

- The Shorebook Watch app starts and stops a session from the wrist. It needs the Shorebook iPhone app; it does not work on its own.
- During a session it records the start and end time, the GPS track (when the watch has GPS) and heart rate.
- It counts waves ridden from the watch's motion data. The count is an estimate; the session screen labels it "≈ waves".
- It works without a phone or a connection in the water and syncs the session to the iPhone app afterwards.
- After the session the iPhone app adds the tide, swell and wind for that spot and time.
- Not yet decided / not measured: battery use per hour of surfing; the list of supported Apple Watch models and watchOS versions; water-lock behaviour on older models.
