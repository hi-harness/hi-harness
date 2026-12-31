// react-native-webrtc exposes the candidate line but not RTCIceCandidate.type.
export function candidateFields(line: string) {
  return line.trim().replace(/^a=/, '').split(/\s+/);
}

// A Hub peer has one application m-line and one ICE generation. Native bridges
// may emit candidates before setLocalDescription resolves or include them in SDP.
export function trickleIce(
  peer: RTCPeerConnection,
  emit: (value: Pick<RTCIceCandidate, 'candidate' | 'sdpMid' | 'sdpMLineIndex'> | null) => void,
) {
  const early: (RTCIceCandidate | null)[] = [];
  const seen = new Set<string>();
  let sent = false;
  let done = false;
  let mid: string | undefined;
  let ufrag: string | undefined;
  function candidate(value: RTCIceCandidate | null) {
    if (done) return;
    if (!sent) {
      early.push(value);
      return;
    }
    if (!value?.candidate) {
      done = true;
      return emit(null);
    }
    const line = value.candidate;
    const generation = value.usernameFragment ?? /\bufrag (\S+)/.exec(line)?.[1];
    if (
      (generation && generation !== ufrag) ||
      (value.sdpMid != null && value.sdpMid !== mid) ||
      (value.sdpMLineIndex != null && value.sdpMLineIndex !== 0) ||
      seen.has(line)
    )
      return;
    seen.add(line);
    emit({ candidate: line, sdpMid: value.sdpMid ?? mid ?? null, sdpMLineIndex: 0 });
  }
  peer.onicecandidate = (event) => candidate(event.candidate);
  return (sdp: string) => {
    sent = true;
    mid = /^a=mid:(\S+)/m.exec(sdp)?.[1];
    ufrag = /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1];
    for (const line of sdp.split(/\r?\n/))
      if (line.startsWith('a=candidate:')) seen.add(line.slice(2));
    for (const value of early) candidate(value);
    early.length = 0;
    if (peer.iceGatheringState === 'complete') candidate(null);
  };
}
