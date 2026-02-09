package com.arashivision.sdk.demo.ui.setting

import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.Preference
import androidx.preference.SwitchPreference
import com.arashivision.sdk.demo.R
import com.arashivision.sdk.demo.base.BaseEvent
import com.arashivision.sdk.demo.base.BasePreferenceFragment
import com.arashivision.sdk.demo.base.EventStatus
import com.arashivision.sdk.demo.pref.Pref
import com.arashivision.sdk.demo.util.ShareUtils.shareFile
import com.arashivision.sdk.demo.wizard.StreamProtection
import com.arashivision.sdk.demo.wizard.WizardAccessibilityService
import com.arashivision.sdk.demo.wizard.WizardService
import com.arashivision.sdkcamera.log.LogManager

class SettingFragment : BasePreferenceFragment<SettingViewModel>() {

    private var resolutionPreference: ListPreference? = null
    private var bitratePreference: ListPreference? = null

    override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
        setPreferencesFromResource(R.xml.preferences_setting, rootKey)

        initLiveRtmp()
        initLiveResolution()
        initLiveBitrate()
        initLiveBindMobileNetwork()
        initRealTimeCaptureLogs()
        initExportLogs()
        initWizardSettings()
    }

    override fun onResume() {
        super.onResume()
        // Refresh camera-dependent settings when returning to this screen
        updateCameraSettings()
        // Update wizard status indicators
        updateAccessibilityStatus()
        updateBatteryOptimizationStatus()
    }

    /**
     * Update resolution and bitrate preferences based on camera connection status
     */
    private fun updateCameraSettings() {
        val isConnected = viewModel.isCameraConnected()

        // Update resolution preference
        resolutionPreference?.let { pref ->
            if (isConnected) {
                val resolutions = viewModel.getSupportedResolutions()
                if (resolutions.isNotEmpty()) {
                    pref.entries = resolutions.map { it.first }.toTypedArray()
                    pref.entryValues = resolutions.map { it.second }.toTypedArray()
                    pref.isEnabled = true

                    // Set current value
                    val savedValue = Pref.getLiveResolution()
                    val currentValue = savedValue ?: viewModel.getCurrentResolution()
                    if (currentValue != null && resolutions.any { it.second == currentValue }) {
                        pref.value = currentValue
                        pref.summary = resolutions.find { it.second == currentValue }?.first
                    } else if (resolutions.isNotEmpty()) {
                        // Default to first option
                        pref.value = resolutions.first().second
                        pref.summary = resolutions.first().first
                    }
                } else {
                    pref.isEnabled = false
                    pref.summary = getString(R.string.setting_no_resolutions_available)
                }
            } else {
                pref.isEnabled = false
                pref.summary = getString(R.string.setting_connect_camera_to_configure)
            }
        }

        // Update bitrate preference
        bitratePreference?.let { pref ->
            if (isConnected) {
                val bitrates = viewModel.getSupportedBitrates()
                if (bitrates.isNotEmpty()) {
                    pref.entries = bitrates.map { it.first }.toTypedArray()
                    pref.entryValues = bitrates.map { it.second.toString() }.toTypedArray()
                    pref.isEnabled = true

                    // Set current value
                    val savedValue = Pref.getLiveBitrate()
                    val currentValue = savedValue ?: viewModel.getCurrentBitrate()
                    if (currentValue != null && bitrates.any { it.second == currentValue }) {
                        pref.value = currentValue.toString()
                        pref.summary = bitrates.find { it.second == currentValue }?.first
                    } else if (bitrates.isNotEmpty()) {
                        // Default to first option
                        pref.value = bitrates.first().second.toString()
                        pref.summary = bitrates.first().first
                    }
                } else {
                    pref.isEnabled = false
                    pref.summary = getString(R.string.setting_no_bitrates_available)
                }
            } else {
                pref.isEnabled = false
                pref.summary = getString(R.string.setting_connect_camera_to_configure)
            }
        }
    }

    private fun initLiveRtmp() {
        val key = getString(R.string.pref_live_rtmp)
        val editTextPreference = findPreference<EditTextPreference>(key)
        editTextPreference?.summary = Pref.getLiveRtmp()
        editTextPreference?.setOnPreferenceChangeListener { preference, newValue ->
            preference.summary = newValue as String
            true
        }
    }

    private fun initLiveResolution() {
        val key = getString(R.string.pref_live_resolution)
        resolutionPreference = findPreference(key)
        resolutionPreference?.setOnPreferenceChangeListener { preference, newValue ->
            val value = newValue as String
            Pref.setLiveResolution(value)

            // Update summary to show selected resolution
            val resolutions = viewModel.getSupportedResolutions()
            val displayName = resolutions.find { it.second == value }?.first ?: value
            preference.summary = displayName
            true
        }
    }

    private fun initLiveBitrate() {
        val key = getString(R.string.pref_live_bitrate)
        bitratePreference = findPreference(key)
        bitratePreference?.setOnPreferenceChangeListener { preference, newValue ->
            val value = (newValue as String).toIntOrNull()
            Pref.setLiveBitrate(value)

            // Update summary to show selected bitrate
            val bitrates = viewModel.getSupportedBitrates()
            val displayName = bitrates.find { it.second == value }?.first ?: "${value} Mbps"
            preference.summary = displayName
            true
        }
    }

    private fun initLiveBindMobileNetwork() {
        val key = getString(R.string.pref_live_bind_mobile_network)
        val switchPreference = findPreference<SwitchPreference>(key)
        switchPreference?.isChecked = Pref.getLiveBindMobileNetwork()
        switchPreference?.setOnPreferenceChangeListener { _, newValue ->
            Pref.setLiveBindMobileNetwork(newValue as Boolean)
            true
        }
    }

    private fun initRealTimeCaptureLogs() {
        val key = getString(R.string.pref_real_time_capture_logs)
        val switchPref = findPreference<SwitchPreference>(key)
        switchPref?.isChecked = Pref.getRealTimeCaptureLogs()
        switchPref?.setOnPreferenceChangeListener { _, newValue ->
            if (newValue as Boolean) {
                LogManager.instance.startLogDumper()
            } else {
                LogManager.instance.stopLogDumper()
            }
            true
        }
    }

    private fun initExportLogs() {
        val key = getString(R.string.pref_export_log)
        val preference = findPreference<Preference>(key)
        preference?.setOnPreferenceClickListener {
            activity?.let { viewModel.exportTodayLog(it) }
            true
        }
    }

    // =========================================================================
    // Wizard Settings
    // =========================================================================

    private fun initWizardSettings() {
        // Enable/Disable wizard toggle
        findPreference<SwitchPreference>(getString(R.string.pref_wizard_auto_start))?.apply {
            isChecked = Pref.getWizardAutoStart()
            setOnPreferenceChangeListener { _, newValue ->
                val enabled = newValue as Boolean
                if (enabled) {
                    WizardService.start(requireContext())
                } else {
                    WizardService.stop(requireContext())
                }
                true
            }
        }

        // Server URL
        findPreference<EditTextPreference>(getString(R.string.pref_wizard_server_url))?.apply {
            summary = Pref.getWizardServerUrl()
            setOnPreferenceChangeListener { preference, newValue ->
                preference.summary = newValue as String
                // Restart service if running to apply new URL
                if (Pref.getWizardAutoStart()) {
                    WizardService.stop(requireContext())
                    WizardService.start(requireContext())
                }
                true
            }
        }

        // Stream path
        findPreference<EditTextPreference>(getString(R.string.pref_wizard_stream_path))?.apply {
            summary = Pref.getWizardStreamPath()
            setOnPreferenceChangeListener { preference, newValue ->
                preference.summary = newValue as String
                // Restart service if running to apply new path
                if (Pref.getWizardAutoStart()) {
                    WizardService.stop(requireContext())
                    WizardService.start(requireContext())
                }
                true
            }
        }

        // Battery optimization
        findPreference<Preference>("pref_wizard_battery_optimization")?.apply {
            setOnPreferenceClickListener {
                android.util.Log.d("SettingFragment", "Battery optimization clicked!")
                val result = StreamProtection.requestDisableBatteryOptimization(requireContext())
                android.util.Log.d("SettingFragment", "Battery optimization result: $result")
                true
            }
        }

        // Accessibility settings link
        findPreference<Preference>("pref_wizard_accessibility")?.apply {
            setOnPreferenceClickListener {
                val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                startActivity(intent)
                true
            }
        }
    }

    private fun updateAccessibilityStatus() {
        val isEnabled = WizardAccessibilityService.isServiceEnabled
        android.util.Log.d("SettingFragment", "Accessibility isEnabled: $isEnabled")
        findPreference<Preference>("pref_wizard_accessibility")?.apply {
            summary = if (isEnabled) {
                "Enabled ✓"
            } else {
                getString(R.string.setting_wizard_accessibility_summary)
            }
        }
    }

    private fun updateBatteryOptimizationStatus() {
        val isDisabled = StreamProtection.isBatteryOptimizationDisabled(requireContext())
        android.util.Log.d("SettingFragment", "Battery optimization disabled: $isDisabled")

        val pref = findPreference<Preference>("pref_wizard_battery_optimization")
        android.util.Log.d("SettingFragment", "Battery pref found: ${pref != null}")

        pref?.apply {
            val newSummary = if (isDisabled) {
                getString(R.string.setting_wizard_battery_optimization_disabled)
            } else {
                getString(R.string.setting_wizard_battery_optimization_summary)
            }
            android.util.Log.d("SettingFragment", "Setting summary to: $newSummary")
            summary = newSummary
        }
    }

    override fun onEvent(event: BaseEvent?) {
        super.onEvent(event)
        when (event) {
            is SettingEvent.ExportLogEvent -> {
                when (event.status) {
                    EventStatus.START -> showLoading(R.string.setting_exporting_log)
                    EventStatus.SUCCESS -> {
                        hideLoading()
                        activity?.let {
                            event.zipFile?.let { file ->
                                shareFile(it, file)
                            }
                        }
                    }
                    EventStatus.FAILED -> {
                        hideLoading()
                        toast(R.string.setting_export_log_failed)
                    }
                    else -> {}
                }
            }
        }
    }
}