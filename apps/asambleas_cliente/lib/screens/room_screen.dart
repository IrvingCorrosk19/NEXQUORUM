import 'dart:async';

import 'package:camera/camera.dart';
import 'package:flutter/material.dart';
import 'package:livekit_client/livekit_client.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:signalr_netcore/ihub_protocol.dart';
import 'package:signalr_netcore/signalr_client.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../config.dart';
import '../theme.dart';
import 'vote_sheet.dart';

class RoomScreen extends StatefulWidget {
  const RoomScreen({
    super.key,
    required this.api,
    required this.assemblyId,
    required this.camera,
    required this.mic,
    this.facing = 'front',
  });

  final ApiClient api;
  final String assemblyId;
  final bool camera;
  final bool mic;
  final String facing;

  @override
  State<RoomScreen> createState() => _RoomScreenState();
}

class _RoomScreenState extends State<RoomScreen> with WidgetsBindingObserver {
  HubConnection? _hub;
  Room? _room;
  Map<String, dynamic>? _quorum;
  Map<String, dynamic>? _openVote;
  List<Map<String, dynamic>> _people = [];
  List<Map<String, dynamic>> _chat = [];
  final _chatInput = TextEditingController();
  EventsListener<RoomEvent>? _roomEvents;
  String? _error;
  String? _mediaNote;
  String _section = 'sala';
  var _voteOpen = false;
  var _unread = 0;
  var _connected = false;
  var _videoEnabled = false;
  var _canSwitch = false;
  var _switching = false;
  late CameraPosition _position;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _position = widget.facing == 'back' ? CameraPosition.back : CameraPosition.front;
    _videoEnabled = widget.camera;
    _enter();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _room?.removeListener(_onRoomChanged);
    _roomEvents?.dispose();
    _chatInput.dispose();
    unawaited(_stop(leave: false));
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_refresh());
      unawaited(_keepCameraOff());
    }
  }

  Future<void> _enter() async {
    try {
      try {
        await widget.api.postJson('/api/assemblies/${widget.assemblyId}/attendance/presence');
      } on ApiException {
        // Opening the call does not require a presence row.
      }
      await _connectHub();
      try {
        await _connectMedia();
      } catch (error) {
        _mediaNote = 'La sala está abierta. Cámara o micrófono no disponibles: $error';
      }
      await _refresh();
    } on ApiException catch (error) {
      setState(() => _error = error.message);
    } catch (error) {
      final text = error.toString();
      setState(() {
        _error = text.contains('401')
            ? 'La sesión no autorizó la sala. Entra de nuevo a tu cuenta.'
            : 'No se pudo entrar a la sala. $text';
      });
    }
  }

  Future<void> _connectHub() async {
    final header = await widget.api.jar.cookieHeader(Uri.parse('${AppConfig.baseUrl}/hubs/assembly'));
    final headers = MessageHeaders()..setHeaderValue('Cookie', header);
    final hub = HubConnectionBuilder()
        .withUrl(
          '${AppConfig.baseUrl}/hubs/assembly',
          options: HttpConnectionOptions(headers: headers),
        )
        .withAutomaticReconnect(retryDelays: [0, 2000, 5000, 10000])
        .build();
    hub.on('votingOpened', (_) => unawaited(_refresh(showVote: true)));
    hub.on('votingClosed', (_) => unawaited(_refresh()));
    hub.on('quorumUpdated', (_) => unawaited(_refresh()));
    hub.on('participantUpdated', (_) => unawaited(_refresh()));
    hub.on('chatMessageAppended', (args) {
      if (args == null || args.isEmpty || args.first is! Map) return;
      final row = (args.first as Map).map((key, value) => MapEntry(key.toString(), value));
      setState(() {
        _chat.add(row);
        if (_section != 'chat') _unread++;
      });
    });
    hub.onreconnected(({connectionId}) => unawaited(_rejoin()));
    await hub.start();
    await hub.invoke('JoinAssembly', args: [widget.assemblyId, false]);
    _hub = hub;
    setState(() => _connected = true);
  }

  Future<void> _rejoin() async {
    await _hub?.invoke('JoinAssembly', args: [widget.assemblyId, false]);
    await _refresh();
  }

  Future<void> _connectMedia() async {
    if (widget.mic) await Permission.microphone.request();
    final token = await widget.api.postJson('/api/assemblies/${widget.assemblyId}/meeting/join-token');
    final room = Room(
      roomOptions: RoomOptions(
        defaultCameraCaptureOptions: CameraCaptureOptions(cameraPosition: _position),
      ),
    );
    _roomEvents?.dispose();
    _roomEvents = room.createListener()
      ..on<RoomReconnectedEvent>((_) => unawaited(_keepCameraOff()))
      ..on<LocalTrackPublishedEvent>((_) {
        if (mounted) setState(() {});
      })
      ..on<TrackMutedEvent>((_) {
        if (mounted) setState(() {});
      })
      ..on<TrackUnmutedEvent>((_) {
        if (mounted) setState(() {});
      });
    room.addListener(_onRoomChanged);
    _room = room;
    await room.connect(token['serverUrl'].toString(), token['token'].toString());
    if (widget.mic) await room.localParticipant?.setMicrophoneEnabled(true);
    if (!_videoEnabled) return;
    final camera = await Permission.camera.request();
    if (!camera.isGranted) {
      _videoEnabled = false;
      _mediaNote = 'La cámara no está disponible. Puedes seguir en la sala sin video.';
      return;
    }
    await _detectCameras();
    try {
      await room.localParticipant?.setCameraEnabled(
        true,
        cameraCaptureOptions: CameraCaptureOptions(cameraPosition: _position),
      );
    } catch (_) {
      _videoEnabled = false;
      _mediaNote = 'No se pudo abrir la cámara. Puedes seguir en la sala sin video.';
    }
  }

  void _onRoomChanged() {
    if (mounted) setState(() {});
  }

  Future<void> _detectCameras() async {
    try {
      final cameras = await availableCameras();
      var front = false;
      var back = false;
      for (final camera in cameras) {
        if (camera.lensDirection == CameraLensDirection.front) front = true;
        if (camera.lensDirection == CameraLensDirection.back) back = true;
      }
      _canSwitch = front && back;
      if (_position == CameraPosition.front && !front && back) _position = CameraPosition.back;
      if (_position == CameraPosition.back && !back && front) _position = CameraPosition.front;
    } catch (_) {
      _canSwitch = false;
    }
  }

  Future<void> _keepCameraOff() async {
    if (_videoEnabled) return;
    final participant = _room?.localParticipant;
    if (participant != null && participant.isCameraEnabled()) {
      await participant.setCameraEnabled(false);
      if (mounted) setState(() {});
    }
  }

  Future<void> _refresh({bool showVote = false}) async {
    try {
      final quorum = await widget.api.getJson('/api/assemblies/${widget.assemblyId}/quorum');
      final people = await widget.api.getList('/api/assemblies/${widget.assemblyId}/attendance/participants');
      Map<String, dynamic>? vote;
      try {
        final open = await widget.api.getJson('/api/assemblies/${widget.assemblyId}/voting/open');
        final id = open['id']?.toString() ?? '';
        if (id.isNotEmpty && open['status']?.toString() == 'Open') vote = open;
      } on ApiException {
        vote = null;
      }
      final chat = await widget.api.getList('/api/assemblies/${widget.assemblyId}/chat');
      if (!mounted) return;
      setState(() {
        _quorum = quorum;
        _people = [for (final row in people) if (row is Map) row.map((k, v) => MapEntry(k.toString(), v))];
        _openVote = vote;
        _chat = [for (final row in chat) if (row is Map) row.map((k, v) => MapEntry(k.toString(), v))];
        if (vote == null) _voteOpen = false;
        if (showVote && vote != null) _voteOpen = true;
      });
    } on ApiException catch (error) {
      if (mounted) setState(() => _error = error.message);
    }
  }

  Future<void> _toggle(bool camera) async {
    final participant = _room?.localParticipant;
    if (participant == null) return;
    if (camera) {
      final enabled = participant.isCameraEnabled();
      if (enabled) {
        _videoEnabled = false;
        await participant.setCameraEnabled(false);
      } else {
        final status = await Permission.camera.request();
        if (!status.isGranted) {
          if (mounted) setState(() => _mediaNote = 'Puedes seguir en la sala sin video.');
          return;
        }
        await _detectCameras();
        try {
          await participant.setCameraEnabled(true, cameraCaptureOptions: CameraCaptureOptions(cameraPosition: _position));
          _videoEnabled = true;
          _mediaNote = null;
        } catch (_) {
          _videoEnabled = false;
          _mediaNote = 'No se pudo abrir la cámara. Puedes seguir en la sala sin video.';
        }
      }
    } else {
      final enabled = participant.isMicrophoneEnabled();
      await participant.setMicrophoneEnabled(!enabled);
    }
    if (mounted) setState(() {});
  }

  Future<void> _switchCamera() async {
    if (_switching || !_canSwitch || !_videoEnabled) return;
    final track = _localCamera();
    if (track == null) return;
    final previous = _position;
    final next = previous.switched();
    setState(() => _switching = true);
    try {
      await track.setCameraPosition(next);
      _position = next;
      _mediaNote = null;
    } catch (_) {
      try {
        await track.setCameraPosition(previous);
      } catch (_) {}
      _position = previous;
      _mediaNote = 'No se pudo cambiar de cámara. Se mantiene la anterior.';
    } finally {
      _switching = false;
      if (mounted) setState(() {});
    }
  }

  LocalVideoTrack? _localCamera() {
    final participant = _room?.localParticipant;
    if (participant == null) return null;
    for (final publication in participant.videoTrackPublications) {
      final track = publication.track;
      if (track != null && publication.source == TrackSource.camera) return track;
    }
    return null;
  }

  Future<void> _hand() async {
    try {
      await widget.api.postJson('/api/assemblies/${widget.assemblyId}/speakers/request', body: {});
      if (mounted) setState(() => _error = null);
    } on ApiException catch (error) {
      setState(() => _error = error.message);
    }
  }

  Future<void> _send(String text) async {
    if (text.trim().isEmpty) return;
    await widget.api.postJson('/api/assemblies/${widget.assemblyId}/chat', body: {'body': text.trim(), 'asAnnouncement': false});
  }

  Future<void> _leave() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Salir de la sala'),
        content: const Text('Esto registra tu salida. No finaliza la asamblea. Una caída breve de la conexión no es una salida.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancelar')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Salir')),
        ],
      ),
    );
    if (ok != true) return;
    await _stop(leave: true);
    if (mounted) Navigator.of(context).pop();
  }

  Future<void> _stop({required bool leave}) async {
    try {
      if (leave) await _hub?.invoke('LeaveAssembly', args: [widget.assemblyId]);
    } catch (_) {}
    await _hub?.stop();
    await _room?.disconnect();
    _hub = null;
    _room = null;
  }

  @override
  Widget build(BuildContext context) {
    final quorum = _quorum;
    return Theme(
      data: AsambleasTheme.room(),
      child: PopScope(
        canPop: false,
        onPopInvokedWithResult: (didPop, result) {
          if (!didPop) unawaited(_leave());
        },
        child: Scaffold(
          appBar: AppBar(
            title: const Text('Sala'),
            actions: [
              IconButton(onPressed: _leave, icon: const Icon(Icons.logout), tooltip: 'Salir de la sala'),
            ],
          ),
          body: SafeArea(
            child: Column(
              children: [
                if (!_connected) const LinearProgressIndicator(),
                if (_error != null) Material(color: const Color(0xFF7F1D1D), child: Padding(padding: const EdgeInsets.all(8), child: Text(_error!))),
                if (_mediaNote != null) Material(color: const Color(0xFF7C4A03), child: Padding(padding: const EdgeInsets.all(8), child: Text(_mediaNote!))),
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Text(
                    'Quórum ${quorum?['currentCoefficient'] ?? '—'} % · mínimo ${quorum?['requiredPercent'] ?? '—'} % · ${quorum?['contributingParticipants'] ?? 0} personas. El audio no acredita.',
                  ),
                ),
                if (_openVote != null && !_voteOpen)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    child: FilledButton(onPressed: () => setState(() => _voteOpen = true), child: const Text('Hay una votación activa')),
                  ),
                Expanded(child: _body()),
                if (_voteOpen && _openVote != null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Align(
                          alignment: Alignment.centerRight,
                          child: TextButton(onPressed: () => setState(() => _voteOpen = false), child: const Text('Ocultar votación')),
                        ),
                        VoteSheet(api: widget.api, assemblyId: widget.assemblyId, session: _openVote!),
                      ],
                    ),
                  ),
                _controls(),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _body() {
    if (_section == 'personas') {
      return ListView(
        children: [
          for (final person in _people)
            ListTile(
              title: Text(person['displayName']?.toString() ?? 'Participante'),
              subtitle: Text('${person['attendanceStatus'] ?? ''} · coeficiente ${person['coefficientPercent'] ?? person['effectiveCoefficientPercent'] ?? 0}'),
            ),
        ],
      );
    }
    if (_section == 'chat') {
      return Column(
        children: [
          Expanded(
            child: ListView(
              children: [
                for (final message in _chat)
                  ListTile(
                    title: Text(message['body']?.toString() ?? ''),
                    subtitle: Text(message['authorName']?.toString() ?? ''),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(8),
            child: Row(
              children: [
                Expanded(child: TextField(controller: _chatInput, decoration: const InputDecoration(hintText: 'Mensaje'))),
                IconButton(
                  onPressed: () {
                    final text = _chatInput.text;
                    _chatInput.clear();
                    unawaited(_send(text));
                  },
                  icon: const Icon(Icons.send),
                  tooltip: 'Enviar',
                ),
              ],
            ),
          ),
        ],
      );
    }
    return _sala();
  }

  Widget _sala() {
    final local = _localCamera();
    final showLocal = local != null && _room?.localParticipant?.isCameraEnabled() == true;
    final Widget preview = showLocal
        ? ClipRRect(
            borderRadius: BorderRadius.circular(12),
            child: VideoTrackRenderer(local, fit: VideoViewFit.cover),
          )
        : const Center(child: Text('Cámara apagada'));
    final remotes = <VideoTrack>[];
    final participants = _room?.remoteParticipants.values;
    if (participants != null) {
      for (final participant in participants) {
        for (final publication in participant.videoTrackPublications) {
          final track = publication.track;
          if (track != null && !publication.muted) remotes.add(track);
        }
      }
    }
    return ListView(
      padding: const EdgeInsets.all(12),
      children: [
        AspectRatio(
          aspectRatio: 3 / 4,
          child: DecoratedBox(
            decoration: BoxDecoration(color: Colors.black, borderRadius: BorderRadius.circular(12)),
            child: preview,
          ),
        ),
        if (showLocal)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(_position == CameraPosition.front ? 'Cámara frontal' : 'Cámara trasera'),
          ),
        for (final track in remotes)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: AspectRatio(
              aspectRatio: 4 / 3,
              child: VideoTrackRenderer(track, fit: VideoViewFit.cover, mirrorMode: VideoViewMirrorMode.off),
            ),
          ),
      ],
    );
  }

  Widget _controls() {
    final local = _room?.localParticipant;
    return Material(
      color: const Color(0xFF122033),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
          IconButton(onPressed: () => _toggle(false), icon: Icon(local?.isMicrophoneEnabled() == true ? Icons.mic : Icons.mic_off), tooltip: 'Micrófono'),
          IconButton(onPressed: () => _toggle(true), icon: Icon(local?.isCameraEnabled() == true ? Icons.videocam : Icons.videocam_off), tooltip: 'Cámara'),
          if (_canSwitch)
            IconButton(
              onPressed: _videoEnabled && !_switching ? _switchCamera : null,
              icon: const Icon(Icons.cameraswitch),
              tooltip: 'Cambiar cámara',
            ),
          IconButton(onPressed: _hand, icon: const Icon(Icons.back_hand), tooltip: 'Pedir la palabra'),
          IconButton(onPressed: () => setState(() => _section = 'personas'), icon: const Icon(Icons.people), tooltip: 'Participantes'),
          Badge(
            isLabelVisible: _unread > 0,
            label: Text('$_unread'),
            child: IconButton(
              onPressed: () => setState(() {
                _section = 'chat';
                _unread = 0;
              }),
              icon: const Icon(Icons.chat),
              tooltip: 'Chat',
            ),
          ),
          IconButton(onPressed: () => setState(() => _section = 'sala'), icon: const Icon(Icons.video_camera_front), tooltip: 'Sala'),
            ],
          ),
        ),
      ),
    );
  }
}
