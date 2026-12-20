import { applyPendingAssignment, AssignmentStatus } from './mining-rpc.service';

describe('applyPendingAssignment (bitcoin-pocx#13, optional node field)', () => {
  const unassigned: AssignmentStatus = {
    plot_address: 'plot',
    height: 100,
    has_assignment: false,
    state: 'UNASSIGNED',
    forging_address: '',
  };
  const assigned: AssignmentStatus = {
    plot_address: 'plot',
    height: 100,
    has_assignment: true,
    state: 'ASSIGNED',
    forging_address: 'forge',
    assignment_txid: 'aa',
    assignment_height: 50,
    activation_height: 54,
    revoked: false,
  };

  it('leaves a status without pending untouched (older nodes)', () => {
    expect(applyPendingAssignment(unassigned)).toBe(unassigned);
    expect(applyPendingAssignment(assigned)).toBe(assigned);
  });

  it('shows a pending assignment as ASSIGNING without heights', () => {
    const view = applyPendingAssignment({
      ...unassigned,
      pending: { type: 'assignment', txid: 'bb', forging_address: 'forge' },
    });
    expect(view.state).toBe('ASSIGNING');
    expect(view.has_assignment).toBeTrue();
    expect(view.forging_address).toBe('forge');
    expect(view.assignment_txid).toBe('bb');
    expect(view.activation_height).toBeUndefined();
  });

  it('shows a pending revocation as REVOKING, forging address still active', () => {
    const view = applyPendingAssignment({
      ...assigned,
      pending: { type: 'revocation', txid: 'cc' },
    });
    expect(view.state).toBe('REVOKING');
    expect(view.forging_address).toBe('forge');
    expect(view.activation_height).toBe(54);
    expect(view.revocation_txid).toBe('cc');
    expect(view.revocation_effective_height).toBeUndefined();
  });
});
