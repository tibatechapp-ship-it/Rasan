import 'package:flutter_webrtc/flutter_webrtc.dart';
import '../../config.dart';
import '../mesh/local_mesh_service.dart';

class WebrtcCallService {
  RTCPeerConnection? _pc;
  MediaStream? localStream;
  final RTCVideoRenderer localRenderer = RTCVideoRenderer();
  final RTCVideoRenderer remoteRenderer = RTCVideoRenderer();

  Future<void> initRenderers() async {
    await localRenderer.initialize();
    await remoteRenderer.initialize();
  }

  Future<void> disposeRenderers() async {
    await hangUp();
    await localRenderer.dispose();
    await remoteRenderer.dispose();
  }

  Future<void> startCall({
    required String targetPeerId,
    required bool video,
    required bool offlineMeshMode,
    void Function(Map<String, dynamic>)? onOnlineSignal,
  }) async {
    localStream = await navigator.mediaDevices.getUserMedia({
      'audio': true,
      'video': video ? {'facingMode': 'user'} : false,
    });
    localRenderer.srcObject = localStream;

    final config = offlineMeshMode
        ? <String, dynamic>{'iceServers': []}
        : <String, dynamic>{
            'iceServers': [
              {'urls': 'stun:stun.l.google.com:19302'},
              if (Config.turnUsername.isNotEmpty)
                {
                  'urls': Config.turnUrl,
                  'username': Config.turnUsername,
                  'credential': Config.turnPassword,
                }
            ],
          };

    _pc = await createPeerConnection(config);
    for (final track in localStream!.getTracks()) {
      await _pc!.addTrack(track, localStream!);
    }

    _pc!.onTrack = (RTCTrackEvent event) {
      if (event.streams.isNotEmpty) {
        remoteRenderer.srcObject = event.streams.first;
      }
    };

    _pc!.onIceCandidate = (RTCIceCandidate candidate) {
      final signal = {
        'kind': 'ice',
        'candidate': candidate.toMap(),
      };
      if (offlineMeshMode) {
        LocalMeshService.instance.sendRtcSignal(targetPeerId, signal);
      } else {
        onOnlineSignal?.call(signal);
      }
    };

    final offer = await _pc!.createOffer();
    await _pc!.setLocalDescription(offer);

    final offerSignal = {'kind': 'offer', 'sdp': offer.sdp, 'type': offer.type};
    if (offlineMeshMode) {
      await LocalMeshService.instance.sendRtcSignal(targetPeerId, offerSignal);
    } else {
      onOnlineSignal?.call(offerSignal);
    }
  }

  Future<void> handleSignal({
    required String fromPeerId,
    required Map<String, dynamic> signal,
    required bool offlineMeshMode,
    bool video = true,
    void Function(Map<String, dynamic>)? onOnlineSignal,
  }) async {
    if (signal['kind'] == 'offer') {
      if (_pc == null) {
        localStream = await navigator.mediaDevices.getUserMedia({
          'audio': true,
          'video': video,
        });
        localRenderer.srcObject = localStream;
        _pc = await createPeerConnection({'iceServers': []});
        for (final t in localStream!.getTracks()) {
          await _pc!.addTrack(t, localStream!);
        }
        _pc!.onTrack = (e) {
          if (e.streams.isNotEmpty) remoteRenderer.srcObject = e.streams.first;
        };
        _pc!.onIceCandidate = (RTCIceCandidate candidate) {
          final sig = {'kind': 'ice', 'candidate': candidate.toMap()};
          if (offlineMeshMode) {
            LocalMeshService.instance.sendRtcSignal(fromPeerId, sig);
          } else {
            onOnlineSignal?.call(sig);
          }
        };
      }
      await _pc!.setRemoteDescription(
        RTCSessionDescription(signal['sdp'] as String, signal['type'] as String),
      );
      final answer = await _pc!.createAnswer();
      await _pc!.setLocalDescription(answer);
      final ansSignal = {'kind': 'answer', 'sdp': answer.sdp, 'type': answer.type};
      if (offlineMeshMode) {
        await LocalMeshService.instance.sendRtcSignal(fromPeerId, ansSignal);
      } else {
        onOnlineSignal?.call(ansSignal);
      }
    } else if (signal['kind'] == 'answer') {
      await _pc?.setRemoteDescription(
        RTCSessionDescription(signal['sdp'] as String, signal['type'] as String),
      );
    } else if (signal['kind'] == 'ice') {
      final c = signal['candidate'] as Map<String, dynamic>;
      await _pc?.addCandidate(
        RTCIceCandidate(
          c['candidate'] as String?,
          c['sdpMid'] as String?,
          c['sdpMLineIndex'] as int?,
        ),
      );
    }
  }

  Future<void> hangUp() async {
    await localStream?.dispose();
    await _pc?.close();
    _pc = null;
    localRenderer.srcObject = null;
    remoteRenderer.srcObject = null;
  }
}
