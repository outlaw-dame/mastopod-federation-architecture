# Federation acknowledged-history sweep lifecycle

Delete-on-ack remains the normal stream retention path. Startup and periodic history sweeps remove only already-acknowledged history using the existing broker-side retention guard. They are not a delivery or retry authority.

An instance now shares a single outstanding history sweep between periodic ticks and explicit callers. A slow or temporarily unresponsive broker cannot cause the instance to accumulate additional four-lane sweep sequences every minute. The operation continues to sweep all four streams, including roles that do not own blocking readers; no change to admission, group validation, ACK semantics, history limits, or startup qualification.

On disconnect the queue advances its existing connection epoch, clears the periodic timer and detaches the old flight. A command already sent to the old connection is not cancelled or reversed. Its settlement cannot dispatch more lane commands into a newer epoch or clear the new flight. The next connection still performs its initial sweep.

Per-lane broker failures remain best-effort and a later sweep can run again. This is local overlap prevention, not distributed leader election or a broker response deadline. Socket shutdown and hosted recovery still need separate operational qualification.

Tests hold one real queue-method invocation through multiple simulated ticks, check explicit callers share the flight, verify continuation after a lane error, and simulate late completion across disconnect/reconnect. No broker commands, retries or intervals are added.
