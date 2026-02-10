package com.arashivision.sdk.demo.wizard

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow

/**
 * Event bus for communication between WizardService and CaptureActivity.
 * 
 * - CaptureActivity emits StreamState events (wizard observes to update dashboard)
 * - WizardService emits Command events (CaptureActivity observes to control streaming)
 */
object WizardEvents {
    
    // =========================================================================
    // Stream State (CaptureActivity -> WizardService -> Dashboard)
    // =========================================================================
    
    private val _streamState = MutableSharedFlow<StreamState>(extraBufferCapacity = 1)
    val streamState: SharedFlow<StreamState> = _streamState
    
    fun emitStreamState(state: StreamState) {
        _streamState.tryEmit(state)
    }
    
    sealed class StreamState {
        object Starting : StreamState()
        object Live : StreamState()
        object Stopping : StreamState()
        object Idle : StreamState()
        data class Error(val message: String?) : StreamState()
    }
    
    // =========================================================================
    // Commands (WizardService -> CaptureActivity)
    // =========================================================================
    
    private val _commands = MutableSharedFlow<Command>(extraBufferCapacity = 1)
    val commands: SharedFlow<Command> = _commands
    
    fun emitCommand(command: Command) {
        _commands.tryEmit(command)
    }
    
    sealed class Command {
        object StartStream : Command()
        object StopStream : Command()
        object CloseCaptureActivity : Command()
    }
}
